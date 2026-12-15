import type { GhPullFile } from '../github/types.js';
import { changedLineCount, parsePatch } from '../diff/parse.js';
import { classifyFile, isDependencyManifest, isLockfile, isSourceFile } from './classify.js';

/**
 * Deterministic risk heuristics for a pull request. These do not judge code
 * quality; they point the reviewing model (and human) at changes that deserve
 * extra care. Every finding names the rule that produced it.
 */

export type Severity = 'low' | 'medium' | 'high';

export interface RiskFinding {
  rule: string;
  severity: Severity;
  path?: string;
  line?: number;
  message: string;
}

export interface RiskReport {
  level: Severity;
  score: number;
  findings: RiskFinding[];
  stats: {
    files: number;
    additions: number;
    deletions: number;
    source_files: number;
    test_files: number;
    files_without_patch: number;
  };
}

export interface RiskOptions {
  largeFileLines: number;
  largeHunkLines: number;
  largePrLines: number;
  largePrFiles: number;
}

export const DEFAULT_RISK_OPTIONS: RiskOptions = {
  largeFileLines: 400,
  largeHunkLines: 150,
  largePrLines: 1000,
  largePrFiles: 50,
};

const WEIGHT: Record<Severity, number> = { high: 30, medium: 12, low: 4 };

interface SensitiveCategory {
  rule: string;
  severity: Severity;
  test: (path: string) => boolean;
  message: string;
}

const SENSITIVE: SensitiveCategory[] = [
  {
    rule: 'sensitive_path.secrets_file',
    severity: 'high',
    test: (p) => /(^|\/)\.env(\.|$)/.test(p) || /\.(pem|key|p12|pfx|keystore|jks)$/i.test(p) || /(^|\/)id_(rsa|ed25519|ecdsa)$/.test(p),
    message: 'Environment or key material file changed; make sure no real credentials are committed.',
  },
  {
    rule: 'sensitive_path.auth',
    severity: 'high',
    test: (p) =>
      !/\.(md|rst|txt|adoc)$/i.test(p) &&
      /(^|[/_.-])(auth|authn|authz|oauth2?|login|logout|session|sessions|passwords?|crypto|jwt|permissions?|rbac|acl|security|csrf|cors)([/_.-]|$)/i.test(
        p,
      ),
    message: 'Authentication, authorization or security-related code changed.',
  },
  {
    rule: 'sensitive_path.migration',
    severity: 'high',
    test: (p) => /(^|\/)(migrations?|alembic|db\/migrate)\//i.test(p) || /\.sql$/i.test(p) || /(^|\/)schema\.prisma$/.test(p),
    message: 'Database migration or schema change; check reversibility, locking and data loss.',
  },
  {
    rule: 'sensitive_path.ci',
    severity: 'medium',
    test: (p) =>
      /^\.github\/(workflows|actions)\//.test(p) ||
      /(^|\/)(\.gitlab-ci\.yml|Jenkinsfile|azure-pipelines\.yml|\.travis\.yml|bitbucket-pipelines\.yml)$/.test(p) ||
      /^\.(circleci|buildkite)\//.test(p),
    message: 'CI/CD configuration changed; check permissions, secrets exposure and third-party actions.',
  },
  {
    rule: 'sensitive_path.infra',
    severity: 'medium',
    test: (p) =>
      /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose\.ya?ml|Procfile|serverless\.ya?ml|nginx\.conf)$/.test(p) ||
      /\.(tf|tfvars|hcl)$/.test(p) ||
      /(^|\/)(k8s|kubernetes|helm|charts|terraform|ansible|infra|deploy|deployment)\//.test(p),
    message: 'Infrastructure or deployment configuration changed.',
  },
];

interface SecretPattern {
  name: string;
  re: RegExp;
  severity: Severity;
}

const SECRET_PATTERNS: SecretPattern[] = [
  { name: 'AWS access key ID', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, severity: 'high' },
  { name: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/, severity: 'high' },
  { name: 'private key', re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/, severity: 'high' },
  { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/, severity: 'high' },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/, severity: 'high' },
  { name: 'Stripe live key', re: /\b[rs]k_live_[0-9A-Za-z]{16,}\b/, severity: 'high' },
  { name: 'JSON Web Token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, severity: 'medium' },
];

const GENERIC_SECRET =
  /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)\b["']?\s*[:=]\s*["']([^"'\s]{8,})["']/i;
const PLACEHOLDER = /^(\$\{|<|\{\{|%|your|xxx|changeme|change_me|example|dummy|placeholder|redacted|\*+$|test|fake|sample)/i;

/** Show only enough of a suspected secret to locate it. */
export function redact(value: string): string {
  return value.length <= 8 ? '****' : `${value.slice(0, 4)}…(${value.length} chars)`;
}

function scanLineForSecrets(text: string): { name: string; severity: Severity; match: string } | null {
  for (const p of SECRET_PATTERNS) {
    const m = p.re.exec(text);
    if (m) return { name: p.name, severity: p.severity, match: m[0] };
  }
  const g = GENERIC_SECRET.exec(text);
  const value = g?.[2];
  if (g && value && !PLACEHOLDER.test(value) && !/process\.env|os\.environ|getenv/i.test(text)) {
    return { name: `hard-coded ${g[1] ?? 'secret'}`, severity: 'medium', match: value };
  }
  return null;
}

export function analyzeRisk(files: GhPullFile[], options: Partial<RiskOptions> = {}): RiskReport {
  const opts = { ...DEFAULT_RISK_OPTIONS, ...options };
  const findings: RiskFinding[] = [];
  let additions = 0;
  let deletions = 0;
  let sourceFiles = 0;
  let testFiles = 0;
  let noPatch = 0;
  const changedSource: string[] = [];
  const manifests: string[] = [];
  const lockfiles: string[] = [];

  for (const file of files) {
    const path = file.filename;
    const flags = classifyFile(file);
    additions += file.additions;
    deletions += file.deletions;

    if (flags.test) testFiles++;
    if (isSourceFile(path)) {
      sourceFiles++;
      if (file.status !== 'removed') changedSource.push(path);
    }
    if (isDependencyManifest(path)) manifests.push(path);
    if (isLockfile(path)) lockfiles.push(path);

    for (const cat of SENSITIVE) {
      if (cat.test(path)) findings.push({ rule: cat.rule, severity: cat.severity, path, message: cat.message });
    }

    if (!flags.lockfile && !flags.generated && file.changes > opts.largeFileLines) {
      findings.push({
        rule: 'size.large_file',
        severity: 'medium',
        path,
        message: `${file.changes} changed lines in one file (threshold ${opts.largeFileLines}); consider reviewing it in parts.`,
      });
    }

    if (!flags.patch_available) {
      if (!flags.binary && file.changes > 0) {
        noPatch++;
        findings.push({
          rule: 'diff.unavailable',
          severity: 'medium',
          path,
          message: 'GitHub did not return a diff for this file (too large); it cannot be reviewed or scanned here.',
        });
      }
      continue;
    }

    const hunks = parsePatch(file.patch ?? '');
    for (const hunk of hunks) {
      const changed = changedLineCount(hunk);
      if (!flags.lockfile && !flags.generated && changed > opts.largeHunkLines) {
        findings.push({
          rule: 'size.large_hunk',
          severity: 'low',
          path,
          line: hunk.newStart,
          message: `Hunk at line ${hunk.newStart} changes ${changed} lines (threshold ${opts.largeHunkLines}).`,
        });
      }
      if (flags.lockfile) continue;
      for (const line of hunk.lines) {
        if (line.kind !== 'add') continue;
        const hit = scanLineForSecrets(line.raw.slice(1));
        if (!hit) continue;
        const severity: Severity = flags.test && hit.severity !== 'high' ? 'low' : hit.severity;
        findings.push({
          rule: 'secret.possible',
          severity,
          path,
          ...(line.newLine !== null ? { line: line.newLine } : {}),
          message: `Added line looks like a ${hit.name} (${redact(hit.match)}). Verify it is not a real credential.`,
        });
      }
    }
  }

  if (changedSource.length > 0 && testFiles === 0) {
    const shown = changedSource.slice(0, 10).join(', ');
    const more = changedSource.length > 10 ? ` and ${changedSource.length - 10} more` : '';
    findings.push({
      rule: 'tests.missing',
      severity: 'medium',
      message: `Source files changed with no test changes: ${shown}${more}.`,
    });
  }

  if (manifests.length > 0) {
    findings.push({
      rule: 'dependencies.manifest_changed',
      severity: 'medium',
      message: `Dependency manifest changed (${manifests.join(', ')}); check for new, removed or upgraded packages.`,
    });
  } else if (lockfiles.length > 0) {
    findings.push({
      rule: 'dependencies.lockfile_only',
      severity: 'low',
      message: `Lockfile changed without a manifest change (${lockfiles.join(', ')}); confirm the resolution change is intended.`,
    });
  }

  const totalChanged = additions + deletions;
  if (totalChanged > opts.largePrLines || files.length > opts.largePrFiles) {
    findings.push({
      rule: 'size.large_pr',
      severity: 'medium',
      message: `Large pull request: ${files.length} files, ${totalChanged} changed lines. Large PRs hide defects; consider splitting.`,
    });
  }

  // Each rule counts once, at its highest severity, so five CI files touched by
  // one dependency bump weigh the same as one: the score measures how many
  // different concerns a PR raises, not how many files repeat the same one.
  const worstByRule = new Map<string, number>();
  for (const f of findings) {
    worstByRule.set(f.rule, Math.max(worstByRule.get(f.rule) ?? 0, WEIGHT[f.severity]));
  }
  const score = Math.min(100, [...worstByRule.values()].reduce((sum, w) => sum + w, 0));
  const level: Severity = findings.some((f) => f.severity === 'high') || score >= 60
    ? 'high'
    : findings.some((f) => f.severity === 'medium') || score >= 20
      ? 'medium'
      : 'low';

  const order: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);

  return {
    level,
    score,
    findings,
    stats: {
      files: files.length,
      additions,
      deletions,
      source_files: sourceFiles,
      test_files: testFiles,
      files_without_patch: noPatch,
    },
  };
}
