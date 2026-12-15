import { describe, expect, it } from 'vitest';

import { buildLineMap, changedLineCount, parsePatch } from '../src/diff/parse.js';
import { files } from './helpers.js';

const TWO_HUNKS = [
  '@@ -1,3 +1,4 @@',
  ' a',
  '-b',
  '+B',
  '+C',
  ' d',
  '@@ -10,2 +11,2 @@ function fn()',
  ' x',
  '-y',
  '+Y',
  '\\ No newline at end of file',
].join('\n');

describe('parsePatch', () => {
  it('assigns old/new line numbers and GitHub diff positions', () => {
    const hunks = parsePatch(TWO_HUNKS);
    expect(hunks).toHaveLength(2);
    const [h1, h2] = hunks;
    expect(h1?.headerPosition).toBe(0);
    expect(h1?.lines.map((l) => [l.kind, l.oldLine, l.newLine, l.position])).toEqual([
      ['context', 1, 1, 1],
      ['del', 2, null, 2],
      ['add', null, 2, 3],
      ['add', null, 3, 4],
      ['context', 3, 4, 5],
    ]);
    // The second hunk header itself takes a position.
    expect(h2?.headerPosition).toBe(6);
    expect(h2?.lines.map((l) => [l.kind, l.oldLine, l.newLine, l.position])).toEqual([
      ['context', 10, 11, 7],
      ['del', 11, null, 8],
      ['add', null, 12, 9],
      ['meta', null, null, 10],
    ]);
    if (!h1) throw new Error('missing hunk');
    expect(changedLineCount(h1)).toBe(3);
  });

  it('defaults omitted hunk lengths to 1', () => {
    const [h] = parsePatch('@@ -5 +5 @@\n-old\n+new');
    expect(h).toMatchObject({ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1 });
  });

  it('is consistent with the hunk headers of real GitHub patches', () => {
    for (const f of files) {
      for (const h of parsePatch(f.patch ?? '')) {
        const oldCount = h.lines.filter((l) => l.oldLine !== null).length;
        const newCount = h.lines.filter((l) => l.newLine !== null).length;
        expect(oldCount, `${f.filename} ${h.header}`).toBe(h.oldLines);
        expect(newCount, `${f.filename} ${h.header}`).toBe(h.newLines);
      }
    }
  });
});

describe('buildLineMap', () => {
  it('maps commentable lines on each side', () => {
    const map = buildLineMap(parsePatch(TWO_HUNKS));
    expect(map.get('RIGHT:3')).toEqual({ position: 4, hunkIndex: 0, kind: 'add' });
    expect(map.get('LEFT:2')).toEqual({ position: 2, hunkIndex: 0, kind: 'del' });
    expect(map.get('LEFT:10')).toEqual({ position: 7, hunkIndex: 1, kind: 'context' });
    expect(map.get('RIGHT:12')).toEqual({ position: 9, hunkIndex: 1, kind: 'add' });
    expect(map.has('RIGHT:5')).toBe(false);
    expect(map.has('RIGHT:2000')).toBe(false);
  });
});
