import { readFileSync } from 'node:fs';

import { http, HttpResponse } from 'msw';

import type { GhPullFile, GhPullRequest, GhReviewComment } from '../src/github/types.js';

/**
 * Responses recorded from the public GitHub REST API for
 * https://github.com/expressjs/express/pull/7459 (MIT-licensed project).
 */
function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/express-7459/${name}`, import.meta.url), 'utf8');
}

export const API = 'https://api.github.com';
export const PR = { owner: 'expressjs', repo: 'express', pull_number: 7459 } as const;
export const pull = JSON.parse(fixture('pull.json')) as GhPullRequest;
export const files = JSON.parse(fixture('files.json')) as GhPullFile[];
export const comments = JSON.parse(fixture('comments.json')) as GhReviewComment[];
export const responseJs = fixture('response.js.txt');
export const HEAD_SHA = pull.head.sha;

/** msw handlers that serve the recorded PR. */
export function expressHandlers() {
  const base = `${API}/repos/expressjs/express`;
  return [
    http.get(`${base}/pulls/7459`, () => HttpResponse.json(pull, { headers: { etag: '"pull-v1"' } })),
    http.get(`${base}/pulls/7459/files`, () => HttpResponse.json(files, { headers: { etag: '"files-v1"' } })),
    http.get(`${base}/pulls/7459/comments`, () => HttpResponse.json(comments)),
    http.get(`${base}/pulls/7459/reviews`, () => HttpResponse.json([])),
    http.get(`${base}/contents/lib/response.js`, ({ request }) => {
      if (request.headers.get('accept') !== 'application/vnd.github.raw+json') {
        return HttpResponse.json({ message: 'test expects raw accept header' }, { status: 400 });
      }
      return HttpResponse.text(responseJs);
    }),
  ];
}

/** Build a synthetic PR file from a patch, computing the counts GitHub would report. */
export function makeFile(filename: string, patch?: string, extra: Partial<GhPullFile> = {}): GhPullFile {
  const lines = patch?.split('\n') ?? [];
  const additions = lines.filter((l) => l.startsWith('+')).length;
  const deletions = lines.filter((l) => l.startsWith('-')).length;
  return {
    filename,
    status: 'modified',
    additions,
    deletions,
    changes: additions + deletions,
    ...(patch !== undefined ? { patch } : {}),
    ...extra,
  };
}

/** A single-hunk patch that adds the given lines to an empty file. */
export function addedPatch(lines: string[]): string {
  return [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');
}
