import { describe, expect, it } from 'vitest';

import { analyzeRisk, redact } from '../src/analysis/risk.js';
import { addedPatch, files, makeFile } from './helpers.js';

const rules = (r: ReturnType<typeof analyzeRisk>) => r.findings.map((f) => f.rule);

describe('analyzeRisk', () => {
  it('rates the recorded express PR (source + test change) as low risk', () => {
    const report = analyzeRisk(files);
    expect(report.findings).toEqual([]);
    expect(report).toMatchObject({ level: 'low', score: 0 });
    expect(report.stats).toEqual({
      files: 2,
      additions: 21,
      deletions: 4,
      source_files: 1,
      test_files: 1,
      files_without_patch: 0,
    });
  });

  it('flags sensitive paths by category', () => {
    const report = analyzeRisk([
      makeFile('.github/workflows/ci.yml', addedPatch(['on: push'])),
      makeFile('db/migrations/0001_init.sql', addedPatch(['CREATE TABLE t (id int);'])),
      makeFile('src/auth/login.ts', addedPatch(['export {}'])),
      makeFile('Dockerfile', addedPatch(['FROM node:22'])),
      makeFile('.env.production', addedPatch(['A=1'])),
      makeFile('docs/SECURITY.md', addedPatch(['policy'])),
      makeFile('test/login.test.ts', addedPatch(['it()'])),
    ]);
    const byPath: Record<string, string> = Object.fromEntries(
      report.findings.flatMap((f) => (f.path ? [[f.path, f.rule] as const] : [])),
    );
    expect(byPath).toMatchObject({
      '.github/workflows/ci.yml': 'sensitive_path.ci',
      'db/migrations/0001_init.sql': 'sensitive_path.migration',
      'src/auth/login.ts': 'sensitive_path.auth',
      Dockerfile: 'sensitive_path.infra',
      '.env.production': 'sensitive_path.secrets_file',
    });
    expect(byPath['docs/SECURITY.md']).toBeUndefined();
    expect(report.level).toBe('high');
  });

  it('detects likely secrets in added lines and redacts them', () => {
    const key = 'AKIAABCDEFGHIJKLMNOP';
    const report = analyzeRisk([
      makeFile(
        'src/config.ts',
        [
          '@@ -1,2 +1,4 @@',
          ' const a = 1;',
          `-const old = "${key}";`,
          `+const awsKey = "${key}";`,
          '+const password = "hunter2hunter2";',
          ' export {};',
        ].join('\n'),
      ),
      makeFile('test/config.test.ts', addedPatch(['const password = "s3cr3tpassword";'])),
    ]);
    const secrets = report.findings.filter((f) => f.rule === 'secret.possible');
    expect(secrets.map((s) => [s.path, s.line, s.severity])).toEqual([
      ['src/config.ts', 2, 'high'],
      ['src/config.ts', 3, 'medium'],
      ['test/config.test.ts', 1, 'low'],
    ]);
    // Deleted lines are not scanned, and the full secret never appears in output.
    expect(JSON.stringify(report)).not.toContain(key);
    expect(JSON.stringify(report)).not.toContain('hunter2hunter2');
  });

  it('ignores placeholders and environment lookups', () => {
    const report = analyzeRisk([
      makeFile(
        'src/settings.py',
        addedPatch([
          'password = "changeme123"',
          'api_key = os.environ["API_KEY"]',
          'secret: "${SECRET_FROM_VAULT}"',
        ]),
      ),
      makeFile('tests/test_settings.py', addedPatch(['pass'])),
    ]);
    expect(rules(report)).not.toContain('secret.possible');
  });

  it('flags source changes without test changes', () => {
    expect(rules(analyzeRisk([makeFile('src/a.ts', addedPatch(['x']))]))).toContain('tests.missing');
    expect(
      rules(analyzeRisk([makeFile('src/a.ts', addedPatch(['x'])), makeFile('src/a.test.ts', addedPatch(['t']))])),
    ).not.toContain('tests.missing');
    // Docs-only changes need no tests.
    expect(rules(analyzeRisk([makeFile('README.md', addedPatch(['x']))]))).toEqual([]);
  });

  it('distinguishes manifest and lockfile-only dependency changes', () => {
    expect(rules(analyzeRisk([makeFile('package.json', addedPatch(['{}']))]))).toContain('dependencies.manifest_changed');
    const lockOnly = analyzeRisk([makeFile('package-lock.json', addedPatch(['{}']))]);
    expect(rules(lockOnly)).toEqual(['dependencies.lockfile_only']);
    expect(lockOnly.level).toBe('low');
  });

  it('flags large files, large hunks, large PRs and missing diffs', () => {
    const big = Array.from({ length: 450 }, (_, i) => `line ${i}`);
    const report = analyzeRisk([
      makeFile('src/big.ts', addedPatch(big)),
      makeFile('src/big.test.ts', addedPatch(big)),
      makeFile('src/huge.ts', undefined, { additions: 6000, deletions: 0, changes: 6000 }),
    ]);
    expect(rules(report)).toEqual(
      expect.arrayContaining(['size.large_file', 'size.large_hunk', 'size.large_pr', 'diff.unavailable']),
    );
    expect(report.stats.files_without_patch).toBe(1);
  });

  it('counts each rule once in the score, at its worst severity', () => {
    const workflows = Array.from({ length: 5 }, (_, i) => makeFile(`.github/workflows/w${i}.yml`, addedPatch(['x'])));
    const report = analyzeRisk(workflows);
    expect(report.findings).toHaveLength(5);
    expect(report).toMatchObject({ score: 12, level: 'medium' });
  });

  it('caps the score at 100 and orders findings by severity', () => {
    const report = analyzeRisk([
      makeFile('README.md', addedPatch(['x'])),
      makeFile('db/migrations/1.sql', addedPatch(['x'])),
      makeFile('src/auth/token.ts', addedPatch(['const k = "AKIAABCDEFGHIJKLMNOP";'])),
      makeFile('.env', addedPatch(['X=1'])),
    ]);
    expect(report.score).toBe(100);
    expect(report.findings[0]?.severity).toBe('high');
    expect(report.findings.at(-1)?.severity).toBe('medium');
  });
});

describe('redact', () => {
  it('keeps only a short prefix', () => {
    expect(redact('AKIAABCDEFGHIJKLMNOP')).toBe('AKIA…(20 chars)');
    expect(redact('short')).toBe('****');
  });
});
