import { describe, expect, it } from 'vitest';

import { buildReview } from '../src/analysis/review.js';
import { HEAD_SHA, files, makeFile } from './helpers.js';

const build = (comments: Parameters<typeof buildReview>[1]['comments'], extraFiles = files) =>
  buildReview(extraFiles, { commitId: HEAD_SHA, event: 'COMMENT', body: 'Summary', comments });

describe('buildReview', () => {
  it('maps comments on added, deleted and context lines to diff positions', () => {
    const { payload, mapped, rejected } = build([
      { path: 'lib/response.js', line: 166, body: 'added line (hunk 1)' },
      { path: 'lib/response.js', line: 165, side: 'LEFT', body: 'deleted comment line' },
      { path: 'lib/response.js', line: 180, body: 'added line (hunk 2)' },
      { path: 'test/res.send.js', line: 620, start_line: 619, body: 'multi-line range' },
    ]);
    expect(rejected).toEqual([]);
    expect(mapped.map((m) => [m.path, m.line, m.side, m.position])).toEqual([
      ['lib/response.js', 166, 'RIGHT', 8],
      ['lib/response.js', 165, 'LEFT', 4],
      ['lib/response.js', 180, 'RIGHT', 17],
      ['test/res.send.js', 620, 'RIGHT', 5],
    ]);
    expect(payload).toMatchObject({ commit_id: HEAD_SHA, event: 'COMMENT', body: 'Summary' });
    expect(payload.comments[3]).toEqual({
      path: 'test/res.send.js',
      line: 620,
      side: 'RIGHT',
      start_line: 619,
      start_side: 'RIGHT',
      body: 'multi-line range',
    });
  });

  it('rejects comments that GitHub would refuse, with reasons', () => {
    const { payload, rejected } = build(
      [
        { path: 'lib/response.js', line: 1, body: 'not in diff' },
        { path: 'lib/other.js', line: 1, body: 'not in PR' },
        { path: 'lib/response.js', line: 165, side: 'LEFT', start_line: 170, body: 'reversed' },
        { path: 'lib/response.js', line: 180, start_line: 166, body: 'spans hunks' },
        { path: 'lib/response.js', line: 166, body: '   ' },
        { path: 'big.bin', line: 1, body: 'no patch' },
      ],
      [...files, makeFile('big.bin')],
    );
    expect(payload.comments).toEqual([]);
    expect(rejected.map((r) => r.reason)).toEqual([
      expect.stringContaining('not an added or context line'),
      'file is not part of this pull request',
      'start_line must be less than line',
      expect.stringContaining('different hunks'),
      'comment body is empty',
      expect.stringContaining('no diff for this file'),
    ]);
  });

  it('omits an empty body', () => {
    const { payload } = buildReview(files, { commitId: HEAD_SHA, event: 'APPROVE', comments: [] });
    expect(payload).toEqual({ commit_id: HEAD_SHA, event: 'APPROVE', comments: [] });
  });
});
