import { GitHubApiError, RateLimitError } from './errors.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GitHubClientOptions {
  /** Personal access token. Optional: public repositories work without one (60 requests/hour). */
  token?: string | undefined;
  /** API root, e.g. https://github.example.com/api/v3 for GitHub Enterprise Server. */
  baseUrl?: string;
  fetch?: FetchLike;
  userAgent?: string;
  /** Retries for 5xx/network errors on GETs and for rate-limit responses. */
  maxRetries?: number;
  /** Longest we will sleep waiting for a rate limit to reset before failing fast. */
  maxRateLimitWaitMs?: number;
  /** Maximum number of cached GET responses (LRU). */
  cacheMaxEntries?: number;
  /** Serve a cached GET without revalidating for this long. 0 = always revalidate with ETag. */
  cacheFreshMs?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

export type Query = Record<string, string | number | undefined>;

export interface RequestOptions {
  query?: Query;
  accept?: string;
}

export interface GitHubResponse<T> {
  data: T;
  status: number;
  /** Raw `Link` header, used for pagination. */
  link: string | null;
  fromCache: boolean;
}

interface CacheEntry {
  etag: string | null;
  lastModified: string | null;
  body: unknown;
  link: string | null;
  storedAt: number;
}

const JSON_ACCEPT = 'application/vnd.github+json';
export const RAW_ACCEPT = 'application/vnd.github.raw+json';
const API_VERSION = '2022-11-28';

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Minimal GitHub REST client built on `fetch`.
 *
 * - Conditional GETs: responses are cached with their ETag / Last-Modified and
 *   revalidated with If-None-Match; a 304 is served from the cache.
 * - Rate limits: honours `retry-after` (secondary limits) and
 *   `x-ratelimit-reset` (primary limits) when the wait is short, otherwise
 *   fails fast with a RateLimitError that says when to come back.
 * - Transient failures: bounded exponential backoff with jitter for 5xx and
 *   network errors, but only for idempotent requests.
 */
export class GitHubClient {
  readonly hasToken: boolean;
  private readonly token: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly userAgent: string;
  private readonly maxRetries: number;
  private readonly maxRateLimitWaitMs: number;
  private readonly cacheMaxEntries: number;
  private readonly cacheFreshMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(opts: GitHubClientOptions = {}) {
    this.token = opts.token?.trim() ? opts.token.trim() : undefined;
    this.hasToken = this.token !== undefined;
    this.baseUrl = (opts.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    // Resolve globalThis.fetch lazily so test interceptors installed later still apply.
    this.fetchImpl = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.userAgent = opts.userAgent ?? 'github-pr-review-mcp';
    this.maxRetries = opts.maxRetries ?? 3;
    this.maxRateLimitWaitMs = opts.maxRateLimitWaitMs ?? 30_000;
    this.cacheMaxEntries = opts.cacheMaxEntries ?? 200;
    this.cacheFreshMs = opts.cacheFreshMs ?? 60_000;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  async get<T>(path: string, opts: RequestOptions = {}): Promise<GitHubResponse<T>> {
    return this.cachedGet<T>(this.url(path, opts.query), opts.accept ?? JSON_ACCEPT, 'json');
  }

  /** GET returning the body as text (e.g. raw file contents). */
  async getText(path: string, opts: RequestOptions = {}): Promise<GitHubResponse<string>> {
    return this.cachedGet<string>(this.url(path, opts.query), opts.accept ?? RAW_ACCEPT, 'text');
  }

  /**
   * Follow `Link: rel="next"` headers. Stops after `maxPages` and reports
   * `truncated: true` so callers can tell the model the list is incomplete.
   * `T` describes the expected item shape; responses are not validated at runtime.
   */
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  async paginate<T>(
    path: string,
    opts: RequestOptions & { maxPages?: number; perPage?: number } = {},
  ): Promise<{ items: T[]; truncated: boolean; pages: number }> {
    const maxPages = opts.maxPages ?? 10;
    let url: string | null = this.url(path, { ...opts.query, per_page: opts.perPage ?? 100 });
    const items: T[] = [];
    let pages = 0;
    while (url !== null && pages < maxPages) {
      const res: GitHubResponse<T[]> = await this.cachedGet<T[]>(url, opts.accept ?? JSON_ACCEPT, 'json');
      if (!Array.isArray(res.data)) {
        throw new GitHubApiError(`Expected a list from ${path}`, { status: res.status });
      }
      items.push(...res.data);
      pages++;
      url = nextLink(res.link);
    }
    return { items, truncated: url !== null, pages };
  }

  async post<T>(path: string, body: unknown): Promise<GitHubResponse<T>> {
    const url = this.url(path);
    const res = await this.send('POST', url, {
      accept: JSON_ACCEPT,
      body: JSON.stringify(body),
      idempotent: false,
    });
    const data = (await res.json()) as T;
    return { data, status: res.status, link: res.headers.get('link'), fromCache: false };
  }

  private url(path: string, query?: Query): string {
    const u = new URL(this.baseUrl + (path.startsWith('/') ? path : `/${path}`));
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  private async cachedGet<T>(url: string, accept: string, as: 'json' | 'text'): Promise<GitHubResponse<T>> {
    const key = `${accept} ${url}`;
    const cached = this.cache.get(key);
    if (cached && this.now() - cached.storedAt < this.cacheFreshMs) {
      this.touch(key, cached);
      return { data: cached.body as T, status: 200, link: cached.link, fromCache: true };
    }

    const res = await this.send('GET', url, {
      accept,
      idempotent: true,
      etag: cached?.etag ?? null,
      lastModified: cached?.lastModified ?? null,
    });

    if (res.status === 304 && cached) {
      cached.storedAt = this.now();
      this.touch(key, cached);
      return { data: cached.body as T, status: 304, link: cached.link, fromCache: true };
    }

    const body: unknown = as === 'json' ? await res.json() : await res.text();
    const entry: CacheEntry = {
      etag: res.headers.get('etag'),
      lastModified: res.headers.get('last-modified'),
      body,
      link: res.headers.get('link'),
      storedAt: this.now(),
    };
    this.touch(key, entry);
    return { data: body as T, status: res.status, link: entry.link, fromCache: false };
  }

  /** Insert or refresh an entry at the most-recently-used end, evicting the oldest. */
  private touch(key: string, entry: CacheEntry): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
    while (this.cache.size > this.cacheMaxEntries) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
  }

  private async send(
    method: 'GET' | 'POST',
    url: string,
    opts: { accept: string; idempotent: boolean; body?: string; etag?: string | null; lastModified?: string | null },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      accept: opts.accept,
      'user-agent': this.userAgent,
      'x-github-api-version': API_VERSION,
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (opts.etag) headers['if-none-match'] = opts.etag;
    else if (opts.lastModified) headers['if-modified-since'] = opts.lastModified;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, { method, headers, ...(opts.body !== undefined ? { body: opts.body } : {}) });
      } catch (err) {
        if (opts.idempotent && attempt < this.maxRetries) {
          await this.sleep(this.backoff(attempt));
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new GitHubApiError(`Network error calling GitHub (${method} ${pathOf(url)}): ${msg}`, {
          status: 0,
          hint: 'Check network connectivity and GITHUB_API_URL, then retry.',
        });
      }

      if (res.ok || res.status === 304) return res;

      const text = await res.text();
      const rateLimitWait = this.rateLimitWait(res, text);
      if (rateLimitWait !== undefined) {
        if (rateLimitWait <= this.maxRateLimitWaitMs && attempt < this.maxRetries) {
          await this.sleep(rateLimitWait);
          continue;
        }
        throw this.rateLimitError(res, method, url);
      }
      if (res.status >= 500 && opts.idempotent && attempt < this.maxRetries) {
        await this.sleep(this.backoff(attempt));
        continue;
      }
      throw this.toError(res, text, method, url);
    }
  }

  /**
   * Milliseconds to wait if this response is a rate-limit rejection, else undefined.
   * See https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
   */
  private rateLimitWait(res: Response, text: string): number | undefined {
    if (res.status !== 403 && res.status !== 429) return undefined;
    const retryAfter = res.headers.get('retry-after');
    if (retryAfter !== null && /^\d+$/.test(retryAfter.trim())) {
      return Number(retryAfter) * 1000;
    }
    if (res.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      if (Number.isFinite(reset) && reset > 0) {
        return Math.max(0, reset * 1000 - this.now()) + 1000;
      }
      return 60_000;
    }
    if (res.status === 429 || /secondary rate limit|abuse/i.test(text)) {
      // GitHub: with no retry-after header, wait at least one minute.
      return 60_000;
    }
    return undefined;
  }

  private rateLimitError(res: Response, method: string, url: string): RateLimitError {
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    const resetAt = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : undefined;
    const primary = res.headers.get('x-ratelimit-remaining') === '0';
    const hint = primary
      ? this.hasToken
        ? 'Primary rate limit exhausted for this token. Wait until the reset time.'
        : 'Unauthenticated requests are limited to 60 per hour. Set GITHUB_TOKEN to raise the limit to 5,000 per hour.'
      : 'Secondary rate limit hit (too many requests in a short time). Wait at least a minute before retrying.';
    return new RateLimitError(`GitHub rate limit hit on ${method} ${pathOf(url)} (HTTP ${res.status}).`, {
      status: res.status,
      hint,
      ...(resetAt ? { resetAt } : {}),
    });
  }

  private toError(res: Response, text: string, method: string, url: string): GitHubApiError {
    let message = res.statusText || 'request failed';
    let documentationUrl: string | undefined;
    let details = '';
    try {
      const parsed = JSON.parse(text) as { message?: string; documentation_url?: string; errors?: unknown[] };
      if (parsed.message) message = parsed.message;
      documentationUrl = parsed.documentation_url;
      if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        details = ` (${parsed.errors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('; ')})`;
      }
    } catch {
      // Non-JSON body: keep the status text.
    }
    const hint = hintFor(res.status, this.hasToken);
    return new GitHubApiError(`GitHub API ${method} ${pathOf(url)} failed with HTTP ${res.status}: ${message}${details}`, {
      status: res.status,
      ...(hint ? { hint } : {}),
      ...(documentationUrl ? { documentationUrl } : {}),
    });
  }

  private backoff(attempt: number): number {
    const base = Math.min(8_000, 500 * 2 ** attempt);
    return Math.round(base * (0.5 + this.random() / 2));
  }
}

function hintFor(status: number, hasToken: boolean): string | undefined {
  switch (status) {
    case 401:
      return 'GitHub rejected the token. Check that GITHUB_TOKEN is valid and not expired.';
    case 403:
      return hasToken
        ? 'The token lacks permission for this action. Posting reviews needs "Pull requests: write" access.'
        : 'This action needs authentication. Set GITHUB_TOKEN.';
    case 404:
      return hasToken
        ? 'Not found, or the token cannot see this repository. Check owner, repo and number.'
        : 'Not found. Check owner, repo and number. If the repository is private, set GITHUB_TOKEN.';
    case 422:
      return 'GitHub rejected the request as invalid. For reviews, every comment must target a line that is part of the diff.';
    default:
      return undefined;
  }
}

function pathOf(url: string): string {
  const u = new URL(url);
  return u.pathname + u.search;
}

/** Extract the rel="next" URL from a Link header. */
export function nextLink(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part.trim());
    if (m?.[2]?.split(/\s+/).includes('next')) return m[1] ?? null;
  }
  return null;
}
