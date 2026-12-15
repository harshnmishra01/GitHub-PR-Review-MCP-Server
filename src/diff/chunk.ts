import { createHash } from 'node:crypto';

import { classifyFile, isLowSignal } from '../analysis/classify.js';
import type { GhPullFile } from '../github/types.js';
import { UserInputError } from '../github/errors.js';
import { parsePatch, type DiffLine } from './parse.js';

/**
 * Splits a pull request's diff into "units" (one hunk, or a slice of an
 * oversized hunk) and pages through them under a token budget, so a large PR
 * can be read in several calls without overflowing the model's context.
 */

/** Rough token estimate: ~4 characters per token for code and English. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface DiffUnit {
  path: string;
  status: string;
  hunkIndex: number;
  hunkCount: number;
  /** 1-based slice number when a hunk was split to fit the budget. */
  part: number;
  parts: number;
  text: string;
  tokens: number;
}

export interface SkippedFile {
  path: string;
  reason: 'generated' | 'lockfile' | 'binary' | 'no_patch';
}

export interface BuildOptions {
  maxTokens: number;
  includeLowSignal: boolean;
  lineNumbers: boolean;
  /** Restrict to these paths, if given. */
  paths?: string[] | undefined;
}

/** Render one diff line, optionally prefixed with old/new line numbers. */
export function renderLine(l: DiffLine, lineNumbers: boolean): string {
  if (!lineNumbers || l.kind === 'meta') return lineNumbers ? `${' '.repeat(12)}${l.raw}` : l.raw;
  const oldNo = l.oldLine === null ? '' : String(l.oldLine);
  const newNo = l.newLine === null ? '' : String(l.newLine);
  return `${oldNo.padStart(5)} ${newNo.padStart(5)} ${l.raw}`;
}

export function buildUnits(files: GhPullFile[], opts: BuildOptions): { units: DiffUnit[]; skipped: SkippedFile[] } {
  const units: DiffUnit[] = [];
  const skipped: SkippedFile[] = [];
  const wanted = opts.paths ? new Set(opts.paths) : null;

  for (const file of files) {
    if (wanted && !wanted.has(file.filename)) continue;
    const flags = classifyFile(file);
    if (!opts.includeLowSignal && !wanted && isLowSignal(flags)) {
      skipped.push({
        path: file.filename,
        reason: flags.lockfile ? 'lockfile' : flags.generated ? 'generated' : 'binary',
      });
      continue;
    }
    if (!flags.patch_available || file.patch === undefined) {
      skipped.push({ path: file.filename, reason: flags.binary ? 'binary' : 'no_patch' });
      continue;
    }

    const hunks = parsePatch(file.patch);
    hunks.forEach((hunk, hunkIndex) => {
      const body = hunk.lines.map((l) => renderLine(l, opts.lineNumbers));
      const slices = splitLines(body, opts.maxTokens - estimateTokens(hunk.header) - 40);
      slices.forEach((slice, i) => {
        const header = i === 0 ? hunk.header : `${hunk.header} (continued, part ${i + 1}/${slices.length})`;
        const text = [header, ...slice].join('\n');
        units.push({
          path: file.filename,
          status: file.status,
          hunkIndex,
          hunkCount: hunks.length,
          part: i + 1,
          parts: slices.length,
          text,
          tokens: estimateTokens(text) + 1,
        });
      });
    });
  }

  if (wanted) {
    const found = new Set(files.map((f) => f.filename));
    const missing = [...wanted].filter((p) => !found.has(p));
    if (missing.length > 0) {
      throw new UserInputError(`These paths are not changed in this pull request: ${missing.join(', ')}`);
    }
  }
  return { units, skipped };
}

/** Group lines into slices that each fit in `budget` tokens. Over-long single lines are truncated. */
function splitLines(lines: string[], budget: number): string[][] {
  const limit = Math.max(50, budget);
  const slices: string[][] = [];
  let current: string[] = [];
  let used = 0;
  for (let line of lines) {
    let cost = estimateTokens(line) + 1;
    if (cost > limit) {
      const keep = limit * 4 - 40;
      line = `${line.slice(0, keep)} [line truncated: ${line.length - keep} more characters]`;
      cost = estimateTokens(line) + 1;
    }
    if (used + cost > limit && current.length > 0) {
      slices.push(current);
      current = [];
      used = 0;
    }
    current.push(line);
    used += cost;
  }
  if (current.length > 0 || slices.length === 0) slices.push(current);
  return slices;
}

/** Take units from `start` until the budget is used. Always returns at least one unit if any remain. */
export function takePage(units: DiffUnit[], start: number, maxTokens: number): { page: DiffUnit[]; next: number | null } {
  const page: DiffUnit[] = [];
  let used = 0;
  let i = start;
  while (i < units.length) {
    const unit = units[i];
    if (!unit) break;
    if (page.length > 0 && used + unit.tokens > maxTokens) break;
    page.push(unit);
    used += unit.tokens;
    i++;
  }
  return { page, next: i < units.length ? i : null };
}

interface CursorData {
  v: 1;
  /** Head commit the cursor was issued for; paging across a force-push would skip or repeat hunks. */
  sha: string;
  i: number;
  /** Fingerprint of the options that shaped the unit list. */
  o: string;
}

export function encodeCursor(data: Omit<CursorData, 'v'>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...data })).toString('base64url');
}

export function decodeCursor(cursor: string): Omit<CursorData, 'v'> {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<CursorData>;
    if (parsed.v === 1 && typeof parsed.sha === 'string' && typeof parsed.i === 'number' && typeof parsed.o === 'string') {
      return { sha: parsed.sha, i: parsed.i, o: parsed.o };
    }
  } catch {
    // fall through
  }
  throw new UserInputError('cursor is not valid. Call get_diff without a cursor to start from the beginning.');
}

export function optionsFingerprint(opts: BuildOptions): string {
  const key = JSON.stringify([opts.maxTokens, opts.includeLowSignal, opts.lineNumbers, opts.paths ?? null]);
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}
