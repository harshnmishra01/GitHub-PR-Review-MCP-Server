import type { GitHubClientOptions } from './github/client.js';
import { VERSION } from './version.js';

function seconds(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Expected a non-negative number of seconds, got "${value}"`);
  return n;
}

/** Read client options from environment variables. */
export function loadConfig(env: NodeJS.ProcessEnv): GitHubClientOptions {
  return {
    token: env.GITHUB_TOKEN ?? env.GH_TOKEN,
    baseUrl: env.GITHUB_API_URL ?? 'https://api.github.com',
    userAgent: `github-pr-review-mcp/${VERSION}`,
    maxRateLimitWaitMs: seconds(env.PR_REVIEW_MAX_RATE_LIMIT_WAIT_SECONDS, 30) * 1000,
    cacheFreshMs: seconds(env.PR_REVIEW_CACHE_TTL_SECONDS, 60) * 1000,
  };
}
