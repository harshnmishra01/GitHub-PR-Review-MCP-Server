import { readFileSync } from 'node:fs';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { GitHubClient } from '../src/github/client.js';
import { createServer } from '../src/server.js';
import { VERSION } from '../src/version.js';
import { API, HEAD_SHA, PR, expressHandlers } from './helpers.js';

const mock = setupServer(...expressHandlers());
beforeAll(() => {
  mock.listen({ onUnhandledRequest: 'error' });
});
afterEach(() => {
  mock.resetHandlers();
});
afterAll(() => {
  mock.close();
});

async function connect(token?: string) {
  const github = new GitHubClient({ token, cacheFreshMs: 0, sleep: () => Promise.resolve() });
  const server = createServer({ client: github });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'integration-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

type ToolResult = Awaited<ReturnType<Client['callTool']>>;

function textOf(result: ToolResult): string {
  const content = result.content as { type: string; text?: string }[];
  return content.map((c) => c.text ?? '').join('\n');
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of parsed JSON in tests
function jsonOf<T = Record<string, unknown>>(result: ToolResult): T {
  expect(result.isError, textOf(result)).toBeFalsy();
  return JSON.parse(textOf(result)) as T;
}

describe('MCP server over the SDK client', () => {
  it('lists every tool and the review prompt', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'analyze_pr_risk',
      'create_review',
      'get_diff',
      'get_file_content',
      'get_pull_request',
      'list_changed_files',
      'list_review_comments',
    ]);
    const createReview = tools.find((t) => t.name === 'create_review');
    expect(createReview?.annotations?.readOnlyHint).toBe(false);
    expect(createReview?.inputSchema.properties).toHaveProperty('dry_run');

    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(['review_pull_request']);
    const prompt = await client.getPrompt({
      name: 'review_pull_request',
      arguments: { owner: 'expressjs', repo: 'express', pull_number: '7459', focus: 'security' },
    });
    const first = prompt.messages[0]?.content;
    expect(first?.type === 'text' ? first.text : '').toContain('Review pull request expressjs/express#7459');
  });

  it('get_pull_request', async () => {
    const client = await connect();
    const pr = jsonOf(await client.callTool({ name: 'get_pull_request', arguments: { ...PR } }));
    expect(pr).toMatchObject({
      number: 7459,
      title: 'fix(res.send): preserve ETag generation with Transfer-Encoding',
      merged: true,
      head: { sha: HEAD_SHA },
      base: { ref: 'master' },
      stats: { changed_files: 2, additions: 21, deletions: 4 },
    });
  });

  it('list_changed_files', async () => {
    const client = await connect();
    const out = jsonOf<{ total_files: number; files: Record<string, unknown>[] }>(
      await client.callTool({ name: 'list_changed_files', arguments: { ...PR } }),
    );
    expect(out.total_files).toBe(2);
    expect(out.files[1]).toMatchObject({ path: 'test/res.send.js', test: true, lockfile: false, patch_available: true });
  });

  it('get_diff pages through the whole diff with a cursor', async () => {
    const client = await connect();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await client.callTool({
        name: 'get_diff',
        arguments: { ...PR, max_tokens: 500, ...(cursor ? { cursor } : {}) },
      });
      expect(res.isError, textOf(res)).toBeFalsy();
      const text = textOf(res);
      seen.push(...[...text.matchAll(/^-- (hunk \d+\/\d+) --$/gm)].map((m) => m[1] ?? ''));
      cursor = /^next_cursor: (\S+) {2}/m.exec(text)?.[1];
      if (!cursor) break;
    }
    expect(cursor).toBeUndefined();
    expect(seen).toEqual(['hunk 1/2', 'hunk 2/2', 'hunk 1/1']);
  });

  it('get_diff rejects a cursor from a different head commit', async () => {
    const client = await connect();
    const stale = Buffer.from(JSON.stringify({ v: 1, sha: 'deadbeef', i: 1, o: 'x' })).toString('base64url');
    const res = await client.callTool({ name: 'get_diff', arguments: { ...PR, cursor: stale } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('head moved');
  });

  it('get_file_content', async () => {
    const client = await connect();
    const res = await client.callTool({
      name: 'get_file_content',
      arguments: { owner: 'expressjs', repo: 'express', path: 'lib/response.js', ref: HEAD_SHA, start_line: 1, max_lines: 3 },
    });
    const text = textOf(res);
    expect(text).toContain(`lib/response.js @ ${HEAD_SHA} | lines 1-3 of`);
    expect(text).toContain('1| /*!');
    expect(text).toContain('call again with start_line 4');
  });

  it('analyze_pr_risk', async () => {
    const client = await connect();
    const out = jsonOf(await client.callTool({ name: 'analyze_pr_risk', arguments: { ...PR } }));
    expect(out).toMatchObject({ level: 'low', score: 0, head_sha: HEAD_SHA, findings: [] });
  });

  it('list_review_comments', async () => {
    const client = await connect();
    const out = jsonOf<{ comment_count: number; reviews: unknown[]; comments: Record<string, unknown>[] }>(
      await client.callTool({ name: 'list_review_comments', arguments: { ...PR } }),
    );
    expect(out.comment_count).toBe(4);
    expect(out.reviews).toEqual([]);
    expect(out.comments[0]).toMatchObject({ path: '.DS_Store', user: 'krzysdz', body: 'Please remove this file' });
    expect(out.comments[2]).toMatchObject({ in_reply_to_id: out.comments[0]?.id });
  });

  it('create_review defaults to a dry run and reports unmappable comments', async () => {
    const client = await connect();
    const out = jsonOf<{ dry_run: boolean; payload: { commit_id: string; comments: unknown[] }; rejected_comments: unknown[] }>(
      await client.callTool({
        name: 'create_review',
        arguments: {
          ...PR,
          body: 'Looks good overall.',
          comments: [
            { path: 'lib/response.js', line: 180, body: 'Nice: the comment now sits next to the check.' },
            { path: 'lib/response.js', line: 5, body: 'Not in the diff' },
          ],
        },
      }),
    );
    expect(out.dry_run).toBe(true);
    expect(out.payload.commit_id).toBe(HEAD_SHA);
    expect(out.payload.comments).toHaveLength(1);
    expect(out.rejected_comments).toHaveLength(1);
  });

  it('create_review refuses to post without a token', async () => {
    const client = await connect();
    const res = await client.callTool({
      name: 'create_review',
      arguments: { ...PR, body: 'x', dry_run: false },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('needs GITHUB_TOKEN');
  });

  it('create_review posts when dry_run is false and a token is set', async () => {
    let posted: unknown;
    mock.use(
      http.post(`${API}/repos/expressjs/express/pulls/7459/reviews`, async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json({ id: 99, state: 'COMMENTED', html_url: 'https://github.com/r/1' });
      }),
    );
    const client = await connect('test-token');
    const out = jsonOf(
      await client.callTool({
        name: 'create_review',
        arguments: {
          ...PR,
          body: 'Summary',
          dry_run: false,
          expected_head_sha: HEAD_SHA.slice(0, 12),
          comments: [{ path: 'test/res.send.js', line: 620, body: 'Good test.' }],
        },
      }),
    );
    expect(out).toMatchObject({ dry_run: false, review_id: 99, comments_posted: 1 });
    expect(posted).toEqual({
      commit_id: HEAD_SHA,
      event: 'COMMENT',
      body: 'Summary',
      comments: [{ path: 'test/res.send.js', line: 620, side: 'RIGHT', body: 'Good test.' }],
    });
  });

  it('create_review refuses when the head has moved', async () => {
    const client = await connect('test-token');
    const res = await client.callTool({
      name: 'create_review',
      arguments: { ...PR, body: 'x', dry_run: false, expected_head_sha: '0000000' },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Re-read the diff');
  });

  it('turns GitHub errors into readable tool errors', async () => {
    mock.use(
      http.get(`${API}/repos/expressjs/express/pulls/1`, () => HttpResponse.json({ message: 'Not Found' }, { status: 404 })),
    );
    const client = await connect();
    const res = await client.callTool({ name: 'get_pull_request', arguments: { ...PR, pull_number: 1 } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('HTTP 404');
    expect(textOf(res)).toContain('Hint:');
  });

  it('rejects invalid input before calling GitHub', async () => {
    const client = await connect();
    const res = await client.callTool({ name: 'get_pull_request', arguments: { owner: 'a/b', repo: 'r', pull_number: -1 } });
    expect(res.isError).toBe(true);
  });
});

describe('package metadata', () => {
  it('VERSION matches package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });
});
