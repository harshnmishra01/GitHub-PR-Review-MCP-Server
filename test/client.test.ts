import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { GitHubClient, nextLink, type GitHubClientOptions } from '../src/github/client.js';
import { GitHubApiError, RateLimitError, formatError } from '../src/github/errors.js';
import { API } from './helpers.js';

const server = setupServer();
beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' });
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => {
  server.close();
});

const NOW = 1_800_000_000_000;

function makeClient(opts: GitHubClientOptions = {}) {
  const sleep = vi.fn((_ms: number) => Promise.resolve());
  const client = new GitHubClient({ sleep, now: () => NOW, random: () => 0.5, cacheFreshMs: 0, ...opts });
  return { client, sleep };
}

/** Respond with each of `responses` in turn and record the requests. */
function sequence(method: 'get' | 'post', url: string, responses: (() => Response)[]) {
  const requests: Request[] = [];
  server.use(
    http[method](url, ({ request }) => {
      requests.push(request.clone());
      const next = responses[Math.min(requests.length - 1, responses.length - 1)];
      if (!next) throw new Error('no response configured');
      return next();
    }),
  );
  return requests;
}

const ok = (body: unknown = { ok: true }, headers: Record<string, string> = {}) => () =>
  HttpResponse.json(body as Record<string, unknown>, { headers });

describe('GitHubClient headers', () => {
  it('sends auth and API version headers only when a token is set', async () => {
    const reqs = sequence('get', `${API}/x`, [ok()]);
    await makeClient({ token: 'tok' }).client.get('/x');
    await makeClient().client.get('/x');
    expect(reqs[0]?.headers.get('authorization')).toBe('Bearer tok');
    expect(reqs[0]?.headers.get('x-github-api-version')).toBe('2022-11-28');
    expect(reqs[1]?.headers.get('authorization')).toBeNull();
  });
});

describe('conditional GET cache', () => {
  it('revalidates with If-None-Match and serves a 304 from the cache', async () => {
    const reqs = sequence('get', `${API}/repos/o/r`, [
      ok({ name: 'r' }, { etag: '"v1"' }),
      () => new HttpResponse(null, { status: 304 }),
    ]);
    const { client } = makeClient();
    const first = await client.get<{ name: string }>('/repos/o/r');
    const second = await client.get<{ name: string }>('/repos/o/r');
    expect(first).toMatchObject({ data: { name: 'r' }, fromCache: false });
    expect(second).toMatchObject({ data: { name: 'r' }, fromCache: true, status: 304 });
    expect(reqs[0]?.headers.get('if-none-match')).toBeNull();
    expect(reqs[1]?.headers.get('if-none-match')).toBe('"v1"');
  });

  it('skips the network entirely while an entry is fresh', async () => {
    const reqs = sequence('get', `${API}/a`, [ok({ n: 1 }, { etag: '"a"' })]);
    let now = NOW;
    const client = new GitHubClient({ cacheFreshMs: 60_000, now: () => now });
    await client.get('/a');
    now += 30_000;
    expect((await client.get('/a')).fromCache).toBe(true);
    now += 31_000;
    await client.get('/a');
    expect(reqs).toHaveLength(2);
  });

  it('evicts the least recently used entry', async () => {
    const a = sequence('get', `${API}/a`, [ok({}, { etag: '"a"' })]);
    sequence('get', `${API}/b`, [ok({}, { etag: '"b"' })]);
    const { client } = makeClient({ cacheMaxEntries: 1 });
    await client.get('/a');
    await client.get('/b');
    await client.get('/a');
    expect(a[1]?.headers.get('if-none-match')).toBeNull();
  });
});

describe('rate limits', () => {
  it('waits for a primary rate limit reset when it is close, then retries', async () => {
    const reset = NOW / 1000 + 5;
    sequence('get', `${API}/x`, [
      () =>
        HttpResponse.json(
          { message: 'API rate limit exceeded' },
          { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } },
        ),
      ok({ done: true }),
    ]);
    const { client, sleep } = makeClient();
    expect((await client.get('/x')).data).toEqual({ done: true });
    expect(sleep).toHaveBeenCalledWith(6000);
  });

  it('fails fast with a clear error when the reset is far away', async () => {
    sequence('get', `${API}/x`, [
      () =>
        HttpResponse.json(
          { message: 'API rate limit exceeded' },
          { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 3600) } },
        ),
    ]);
    const { client, sleep } = makeClient();
    const err = await client.get('/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).resetAt?.getTime()).toBe(NOW + 3_600_000);
    expect(formatError(err)).toContain('Set GITHUB_TOKEN');
    expect(sleep).not.toHaveBeenCalled();
  });

  it('honours retry-after for secondary rate limits', async () => {
    sequence('get', `${API}/x`, [
      () =>
        HttpResponse.json(
          { message: 'You have exceeded a secondary rate limit' },
          { status: 403, headers: { 'retry-after': '2' } },
        ),
      ok(),
    ]);
    const { client, sleep } = makeClient();
    await client.get('/x');
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('treats a bare 429 as a secondary limit (wait 60s), which exceeds the default wait cap', async () => {
    sequence('get', `${API}/x`, [() => new HttpResponse('slow down', { status: 429 })]);
    const err = await makeClient().client.get('/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(formatError(err)).toContain('Secondary rate limit');
  });

  it('gives up after maxRetries rate-limit responses', async () => {
    const reqs = sequence('get', `${API}/x`, [
      () => HttpResponse.json({}, { status: 429, headers: { 'retry-after': '1' } }),
    ]);
    const err = await makeClient({ maxRetries: 2 }).client.get('/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(reqs).toHaveLength(3);
  });
});

describe('retries and errors', () => {
  it('retries idempotent GETs on 5xx with backoff', async () => {
    const reqs = sequence('get', `${API}/x`, [
      () => new HttpResponse('bad gateway', { status: 502 }),
      () => new HttpResponse('bad gateway', { status: 502 }),
      ok({ fine: 1 }),
    ]);
    const { client, sleep } = makeClient();
    expect((await client.get('/x')).data).toEqual({ fine: 1 });
    expect(reqs).toHaveLength(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([375, 750]);
  });

  it('does not retry a POST on 5xx', async () => {
    const reqs = sequence('post', `${API}/x`, [() => new HttpResponse('boom', { status: 500 })]);
    const err = await makeClient({ token: 't' }).client.post('/x', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubApiError);
    expect((err as GitHubApiError).status).toBe(500);
    expect(reqs).toHaveLength(1);
  });

  it('explains a 404 differently with and without a token', async () => {
    sequence('get', `${API}/x`, [() => HttpResponse.json({ message: 'Not Found' }, { status: 404 })]);
    const anon = await makeClient().client.get('/x').catch((e: unknown) => e);
    const authed = await makeClient({ token: 't' }).client.get('/x').catch((e: unknown) => e);
    expect(formatError(anon)).toMatch(/HTTP 404: Not Found[\s\S]*private, set GITHUB_TOKEN/);
    expect(formatError(authed)).toContain('the token cannot see this repository');
  });

  it('includes validation details from a 422', async () => {
    sequence('post', `${API}/x`, [
      () => HttpResponse.json({ message: 'Unprocessable Entity', errors: ['Line could not be resolved'] }, { status: 422 }),
    ]);
    const err = await makeClient({ token: 't' }).client.post('/x', {}).catch((e: unknown) => e);
    expect(formatError(err)).toContain('Unprocessable Entity (Line could not be resolved)');
  });

  it('retries network errors, then reports them', async () => {
    const fetch = vi.fn(() => Promise.reject(new TypeError('fetch failed')));
    const { client, sleep } = makeClient({ fetch, maxRetries: 1 });
    const err = await client.get('/x').catch((e: unknown) => e);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(err).toMatchObject({ status: 0, message: expect.stringContaining('fetch failed') as unknown });
  });
});

describe('pagination', () => {
  it('follows Link rel="next" and reports truncation', async () => {
    server.use(
      http.get(`${API}/items`, ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get('page') ?? '1');
        const headers: Record<string, string> =
          page < 3 ? { link: `<${API}/items?per_page=100&page=${page + 1}>; rel="next", <${API}/items?page=3>; rel="last"` } : {};
        return HttpResponse.json([page * 10, page * 10 + 1], { headers });
      }),
    );
    const { client } = makeClient();
    expect(await client.paginate<number>('/items')).toEqual({ items: [10, 11, 20, 21, 30, 31], truncated: false, pages: 3 });
    expect(await client.paginate<number>('/items', { maxPages: 2 })).toMatchObject({ items: [10, 11, 20, 21], truncated: true });
  });

  it('parses Link headers', () => {
    expect(nextLink('<https://a/b?page=2>; rel="next", <https://a/b?page=5>; rel="last"')).toBe('https://a/b?page=2');
    expect(nextLink('<https://a/b?page=1>; rel="prev"')).toBeNull();
    expect(nextLink(null)).toBeNull();
  });
});
