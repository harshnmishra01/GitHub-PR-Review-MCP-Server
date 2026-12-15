import { describe, expect, it } from 'vitest';

import {
  buildUnits,
  decodeCursor,
  encodeCursor,
  estimateTokens,
  takePage,
  type BuildOptions,
} from '../src/diff/chunk.js';
import { parsePatch } from '../src/diff/parse.js';
import { UserInputError } from '../src/github/errors.js';
import { addedPatch, files, makeFile } from './helpers.js';

const opts = (o: Partial<BuildOptions> = {}): BuildOptions => ({
  maxTokens: 8000,
  includeLowSignal: false,
  lineNumbers: true,
  ...o,
});

const totalHunks = files.reduce((n, f) => n + parsePatch(f.patch ?? '').length, 0);

describe('buildUnits', () => {
  it('creates one unit per hunk for a small PR', () => {
    const { units, skipped } = buildUnits(files, opts());
    expect(units).toHaveLength(totalHunks);
    expect(skipped).toEqual([]);
    expect(units[0]).toMatchObject({ path: 'lib/response.js', hunkIndex: 0, hunkCount: 2, part: 1, parts: 1 });
    // old/new line-number columns
    expect(units[0]?.text).toContain('  166 +  if (chunk !== undefined) {');
    expect(units[0]?.text).toContain('  168       -  if (chunk !== undefined && !this.get(\'Transfer-Encoding\')) {');
  });

  it('renders raw patch lines when line numbers are off', () => {
    const { units } = buildUnits(files, opts({ lineNumbers: false }));
    expect(units[0]?.text.split('\n')[1]).toBe("   var etagFn = app.get('etag fn')");
  });

  it('skips lockfiles, generated and binary files unless asked', () => {
    const extra = [
      ...files,
      makeFile('package-lock.json', addedPatch(['{}'])),
      makeFile('dist/bundle.min.js', addedPatch(['x'])),
      makeFile('logo.png'),
    ];
    const { units, skipped } = buildUnits(extra, opts());
    expect(units).toHaveLength(totalHunks);
    expect(skipped).toEqual([
      { path: 'package-lock.json', reason: 'lockfile' },
      { path: 'dist/bundle.min.js', reason: 'generated' },
      { path: 'logo.png', reason: 'binary' },
    ]);
    expect(buildUnits(extra, opts({ includeLowSignal: true })).units).toHaveLength(totalHunks + 2);
  });

  it('includes an explicitly requested lockfile and rejects unknown paths', () => {
    const extra = [...files, makeFile('package-lock.json', addedPatch(['{}']))];
    const { units } = buildUnits(extra, opts({ paths: ['package-lock.json'] }));
    expect(units.map((u) => u.path)).toEqual(['package-lock.json']);
    expect(() => buildUnits(extra, opts({ paths: ['nope.ts'] }))).toThrow(UserInputError);
  });

  it('reports files with no patch', () => {
    const { skipped } = buildUnits([makeFile('big.ts', undefined, { changes: 5000 })], opts());
    expect(skipped).toEqual([{ path: 'big.ts', reason: 'no_patch' }]);
  });

  it('splits an oversized hunk into parts that fit the budget without losing lines', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `const value${i} = compute(${i}); // padding padding`);
    const { units } = buildUnits([makeFile('src/big.ts', addedPatch(lines))], opts({ maxTokens: 1000 }));
    expect(units.length).toBeGreaterThan(5);
    for (const u of units) {
      expect(u.tokens).toBeLessThanOrEqual(1000);
      expect(u.parts).toBe(units.length);
    }
    expect(units[1]?.text.split('\n')[0]).toContain('(continued, part 2/');
    const bodyLines = units.flatMap((u) => u.text.split('\n').slice(1));
    expect(bodyLines).toHaveLength(400);
  });

  it('truncates a single line longer than the budget', () => {
    const { units } = buildUnits([makeFile('min.txt', addedPatch(['x'.repeat(20_000)]))], opts({ maxTokens: 500 }));
    expect(units).toHaveLength(1);
    expect(units[0]?.text).toContain('[line truncated:');
    expect(units[0]?.tokens).toBeLessThanOrEqual(500);
  });
});

describe('takePage', () => {
  const units = buildUnits(files, opts()).units;

  it('returns everything when it fits', () => {
    expect(takePage(units, 0, 8000)).toEqual({ page: units, next: null });
  });

  it('stops at the budget and always makes progress', () => {
    const first = units[0];
    if (!first) throw new Error('fixture has no units');
    const { page, next } = takePage(units, 0, first.tokens);
    expect(page).toEqual([first]);
    expect(next).toBe(1);
    // A budget smaller than one unit still returns that unit.
    expect(takePage(units, 1, 1).page).toHaveLength(1);
  });
});

describe('cursor', () => {
  it('round-trips', () => {
    const c = encodeCursor({ sha: 'abc123', i: 4, o: 'f00' });
    expect(decodeCursor(c)).toEqual({ sha: 'abc123', i: 4, o: 'f00' });
  });

  it('rejects garbage', () => {
    expect(() => decodeCursor('not-a-cursor')).toThrow(UserInputError);
    expect(() => decodeCursor(Buffer.from('{"v":2}').toString('base64url'))).toThrow(UserInputError);
  });
});

describe('estimateTokens', () => {
  it('uses ~4 characters per token', () => {
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
  });
});
