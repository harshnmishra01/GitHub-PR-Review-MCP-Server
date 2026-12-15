import type { ReviewPayload } from '../github/api.js';
import type { GhPullFile } from '../github/types.js';
import { buildLineMap, parsePatch, type LineTarget, type Side } from '../diff/parse.js';

export interface DraftComment {
  path: string;
  line: number;
  side?: Side | undefined;
  start_line?: number | undefined;
  body: string;
}

export interface MappedComment {
  path: string;
  line: number;
  side: Side;
  start_line?: number;
  /** GitHub diff position of `line`, for reference. */
  position: number;
}

export interface RejectedComment {
  path: string;
  line: number;
  side: Side;
  reason: string;
}

export interface BuiltReview {
  payload: ReviewPayload;
  mapped: MappedComment[];
  rejected: RejectedComment[];
}

/**
 * Validate draft line comments against the PR diff and build the payload for
 * `POST /repos/{owner}/{repo}/pulls/{n}/reviews`. GitHub only accepts comments
 * on lines that appear in the diff, and a multi-line range must stay within
 * one hunk; anything else is rejected here with a reason instead of failing
 * the whole review with HTTP 422.
 */
export function buildReview(
  files: GhPullFile[],
  input: { commitId: string; event: ReviewPayload['event']; body?: string | undefined; comments: DraftComment[] },
): BuiltReview {
  const maps = new Map<string, Map<string, LineTarget> | null>();
  for (const f of files) {
    maps.set(f.filename, f.patch ? buildLineMap(parsePatch(f.patch)) : null);
  }

  const mapped: MappedComment[] = [];
  const rejected: RejectedComment[] = [];
  const comments: ReviewPayload['comments'] = [];

  for (const c of input.comments) {
    const side: Side = c.side ?? 'RIGHT';
    const reject = (reason: string) => rejected.push({ path: c.path, line: c.line, side, reason });

    if (!maps.has(c.path)) {
      reject('file is not part of this pull request');
      continue;
    }
    const lineMap = maps.get(c.path);
    if (!lineMap) {
      reject('GitHub returned no diff for this file (binary or too large), so it cannot take line comments');
      continue;
    }
    if (c.body.trim() === '') {
      reject('comment body is empty');
      continue;
    }
    const target = lineMap.get(`${side}:${c.line}`);
    if (!target) {
      reject(
        side === 'RIGHT'
          ? 'line is not an added or context line in the diff (use new-file line numbers, or side LEFT for deleted lines)'
          : 'line is not a deleted or context line in the diff (use old-file line numbers)',
      );
      continue;
    }
    if (c.start_line !== undefined) {
      const start = lineMap.get(`${side}:${c.start_line}`);
      if (c.start_line >= c.line) {
        reject('start_line must be less than line');
        continue;
      }
      if (!start) {
        reject('start_line is not in the diff');
        continue;
      }
      if (start.hunkIndex !== target.hunkIndex) {
        reject('start_line and line are in different hunks; a multi-line comment must stay within one hunk');
        continue;
      }
    }

    comments.push({
      path: c.path,
      line: c.line,
      side,
      ...(c.start_line !== undefined ? { start_line: c.start_line, start_side: side } : {}),
      body: c.body,
    });
    mapped.push({
      path: c.path,
      line: c.line,
      side,
      ...(c.start_line !== undefined ? { start_line: c.start_line } : {}),
      position: target.position,
    });
  }

  const payload: ReviewPayload = {
    commit_id: input.commitId,
    event: input.event,
    comments,
    ...(input.body !== undefined && input.body !== '' ? { body: input.body } : {}),
  };
  return { payload, mapped, rejected };
}
