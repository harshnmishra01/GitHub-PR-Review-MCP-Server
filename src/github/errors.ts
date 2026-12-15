/**
 * Errors raised by the GitHub client. Every error carries a short, actionable
 * `hint` because the message is shown to an LLM, which needs to know whether to
 * retry, ask the user for a token, or give up.
 */
export class GitHubApiError extends Error {
  readonly status: number;
  readonly hint: string | undefined;
  readonly documentationUrl: string | undefined;

  constructor(message: string, opts: { status: number; hint?: string; documentationUrl?: string }) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = opts.status;
    this.hint = opts.hint;
    this.documentationUrl = opts.documentationUrl;
  }
}

export class RateLimitError extends GitHubApiError {
  /** When the limit resets, if GitHub told us. */
  readonly resetAt: Date | undefined;

  constructor(message: string, opts: { status: number; hint?: string; resetAt?: Date }) {
    super(message, opts);
    this.name = 'RateLimitError';
    this.resetAt = opts.resetAt;
  }
}

/** Raised for problems with the caller's input that GitHub never saw. */
export class UserInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserInputError';
  }
}

/** Render any error as text suitable for an MCP tool result. */
export function formatError(err: unknown): string {
  if (err instanceof GitHubApiError) {
    const parts = [err.message];
    if (err.hint) parts.push(`Hint: ${err.hint}`);
    if (err instanceof RateLimitError && err.resetAt) {
      parts.push(`Rate limit resets at ${err.resetAt.toISOString()}.`);
    }
    return parts.join('\n');
  }
  if (err instanceof UserInputError) return `Invalid input: ${err.message}`;
  if (err instanceof Error) return `Unexpected error: ${err.message}`;
  return `Unexpected error: ${String(err)}`;
}
