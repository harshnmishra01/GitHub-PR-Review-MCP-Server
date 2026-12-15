import { classifyFile, isLowSignal } from '../analysis/classify.js';
import { analyzeRisk } from '../analysis/risk.js';
import { buildReview, type DraftComment } from '../analysis/review.js';
import {
  buildUnits,
  decodeCursor,
  encodeCursor,
  optionsFingerprint,
  takePage,
  type BuildOptions,
} from '../diff/chunk.js';
import {
  createReview,
  getFileContent,
  getPullRequest,
  listPullFiles,
  listReviewComments,
  listReviews,
  type ReviewPayload,
} from '../github/api.js';
import type { GitHubClient } from '../github/client.js';
import { UserInputError } from '../github/errors.js';
import type { PrRef } from '../github/types.js';

export interface ToolContext {
  client: GitHubClient;
}

function truncate(text: string | null | undefined, max: number): { text: string; truncated: boolean } {
  const t = text ?? '';
  return t.length <= max ? { text: t, truncated: false } : { text: `${t.slice(0, max)}…`, truncated: true };
}

export async function getPullRequestTool(ctx: ToolContext, args: PrRef & { max_body_chars: number }) {
  const pr = await getPullRequest(ctx.client, args);
  const body = truncate(pr.body, args.max_body_chars);
  return {
    repository: `${args.owner}/${args.repo}`,
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    state: pr.state,
    draft: pr.draft ?? false,
    merged: pr.merged ?? pr.merged_at !== null,
    author: pr.user?.login ?? null,
    author_association: pr.author_association ?? null,
    base: { ref: pr.base.ref, sha: pr.base.sha, repo: pr.base.repo?.full_name ?? null },
    head: { ref: pr.head.ref, sha: pr.head.sha, repo: pr.head.repo?.full_name ?? null },
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    merged_at: pr.merged_at,
    closed_at: pr.closed_at,
    stats: {
      commits: pr.commits ?? null,
      changed_files: pr.changed_files ?? null,
      additions: pr.additions ?? null,
      deletions: pr.deletions ?? null,
      comments: pr.comments ?? null,
      review_comments: pr.review_comments ?? null,
    },
    labels: (pr.labels ?? []).map((l) => l.name),
    requested_reviewers: (pr.requested_reviewers ?? []).map((u) => u.login),
    mergeable_state: pr.mergeable_state ?? null,
    body: body.text,
    body_truncated: body.truncated,
  };
}

export async function listChangedFilesTool(ctx: ToolContext, args: PrRef) {
  const { files, truncated } = await listPullFiles(ctx.client, args);
  let additions = 0;
  let deletions = 0;
  let lowSignal = 0;
  const out = files.map((f) => {
    additions += f.additions;
    deletions += f.deletions;
    const flags = classifyFile(f);
    if (isLowSignal(flags)) lowSignal++;
    return {
      path: f.filename,
      status: f.status,
      ...(f.previous_filename ? { previous_path: f.previous_filename } : {}),
      additions: f.additions,
      deletions: f.deletions,
      changes: f.changes,
      ...flags,
    };
  });
  return {
    total_files: files.length,
    truncated,
    ...(truncated ? { note: 'GitHub lists at most 3,000 files per pull request; the list is incomplete.' } : {}),
    totals: { additions, deletions },
    low_signal_files: lowSignal,
    files: out,
  };
}

export interface GetDiffArgs extends PrRef {
  paths?: string[] | undefined;
  max_tokens: number;
  cursor?: string | undefined;
  include_low_signal: boolean;
  line_numbers: boolean;
}

/** Returns the diff page rendered as text, ready for the model to read. */
export async function getDiffTool(ctx: ToolContext, args: GetDiffArgs): Promise<string> {
  const [pr, { files, truncated }] = await Promise.all([
    getPullRequest(ctx.client, args),
    listPullFiles(ctx.client, args),
  ]);
  const opts: BuildOptions = {
    maxTokens: args.max_tokens,
    includeLowSignal: args.include_low_signal,
    lineNumbers: args.line_numbers,
    paths: args.paths,
  };
  const fingerprint = optionsFingerprint(opts);

  let start = 0;
  if (args.cursor) {
    const c = decodeCursor(args.cursor);
    if (c.sha !== pr.head.sha) {
      throw new UserInputError(
        `the pull request head moved from ${c.sha.slice(0, 7)} to ${pr.head.sha.slice(0, 7)} since this cursor was issued. Call get_diff without a cursor to restart.`,
      );
    }
    if (c.o !== fingerprint) {
      throw new UserInputError('cursor was issued with different paths/max_tokens/options. Repeat the original arguments with the cursor.');
    }
    start = c.i;
  }

  const { units, skipped } = buildUnits(files, opts);
  const { page, next } = takePage(units, start, args.max_tokens);
  const nextCursor = next === null ? null : encodeCursor({ sha: pr.head.sha, i: next, o: fingerprint });

  const header = [
    `PR ${args.owner}/${args.repo}#${args.pull_number} @ ${pr.head.sha.slice(0, 12)} | units ${units.length === 0 ? 0 : start + 1}-${start + page.length} of ${units.length} | ~${page.reduce((s, u) => s + u.tokens, 0)} tokens`,
    nextCursor ? `next_cursor: ${nextCursor}  (call get_diff again with this cursor and the same arguments)` : 'next_cursor: none (end of diff)',
  ];
  if (start === 0 && skipped.length > 0) {
    header.push(`skipped: ${skipped.map((s) => `${s.path} (${s.reason})`).join(', ')}`);
  }
  if (truncated) header.push('warning: GitHub returned only the first 3,000 files of this pull request.');
  if (args.line_numbers) header.push('columns: old_line new_line diff_line. Comment on RIGHT with new_line, on LEFT with old_line.');

  const body: string[] = [];
  let lastPath = '';
  for (const u of page) {
    if (u.path !== lastPath) {
      body.push(`\n=== ${u.path} (${u.status}) ===`);
      lastPath = u.path;
    }
    const label = `hunk ${u.hunkIndex + 1}/${u.hunkCount}`;
    body.push(`-- ${label} --`, u.text);
  }
  if (page.length === 0) body.push('\n(no diff content: every changed file was skipped or has no patch)');
  return [...header, ...body].join('\n');
}

export async function getFileContentTool(
  ctx: ToolContext,
  args: { owner: string; repo: string; path: string; ref?: string | undefined; start_line: number; max_lines: number },
): Promise<string> {
  const content = await getFileContent(ctx.client, args);
  if (content.includes('\u0000')) {
    throw new UserInputError(`${args.path} looks like a binary file; its content is not shown.`);
  }
  if (looksLikeDirectoryListing(content)) {
    throw new UserInputError(`${args.path} is a directory, not a file.`);
  }
  const lines = content.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const from = Math.max(1, args.start_line);
  if (from > lines.length && lines.length > 0) {
    throw new UserInputError(`start_line ${from} is past the end of the file (${lines.length} lines).`);
  }
  const to = Math.min(lines.length, from + args.max_lines - 1);
  const width = String(to).length;
  const numbered = lines.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(width)}| ${l}`);
  const more = to < lines.length ? `\n… ${lines.length - to} more lines; call again with start_line ${to + 1}` : '';
  return `${args.path} @ ${args.ref ?? 'default branch'} | lines ${lines.length === 0 ? 0 : from}-${to} of ${lines.length}\n${numbered.join('\n')}${more}`;
}

function looksLikeDirectoryListing(text: string): boolean {
  if (!text.trimStart().startsWith('[')) return false;
  try {
    const parsed = JSON.parse(text) as unknown;
    return (
      Array.isArray(parsed) &&
      parsed.every((e) => typeof e === 'object' && e !== null && 'type' in e && 'sha' in e && 'path' in e)
    );
  } catch {
    return false;
  }
}

export async function analyzePrRiskTool(ctx: ToolContext, args: PrRef) {
  const [pr, { files, truncated }] = await Promise.all([getPullRequest(ctx.client, args), listPullFiles(ctx.client, args)]);
  const report = analyzeRisk(files);
  return {
    pull_request: `${args.owner}/${args.repo}#${args.pull_number}`,
    head_sha: pr.head.sha,
    ...report,
    ...(truncated ? { warning: 'Only the first 3,000 files were analysed.' } : {}),
    note: 'Deterministic path- and pattern-based heuristics. They flag where to look, not whether the code is correct.',
  };
}

export async function listReviewCommentsTool(
  ctx: ToolContext,
  args: PrRef & { include_reviews: boolean; max_body_chars: number },
) {
  const [{ comments, truncated }, reviews] = await Promise.all([
    listReviewComments(ctx.client, args, 5),
    args.include_reviews ? listReviews(ctx.client, args) : Promise.resolve(null),
  ]);
  return {
    ...(reviews
      ? {
          reviews: reviews.map((r) => ({
            id: r.id,
            user: r.user?.login ?? null,
            state: r.state,
            submitted_at: r.submitted_at ?? null,
            body: truncate(r.body, args.max_body_chars).text,
          })),
        }
      : {}),
    comment_count: comments.length,
    truncated,
    comments: comments.map((c) => ({
      id: c.id,
      path: c.path,
      line: c.line ?? null,
      start_line: c.start_line ?? null,
      side: c.side ?? null,
      // GitHub sets `line` to null when the commented code no longer exists in the latest diff.
      outdated: c.line === null || c.line === undefined,
      user: c.user?.login ?? null,
      in_reply_to_id: c.in_reply_to_id ?? null,
      created_at: c.created_at,
      body: truncate(c.body, args.max_body_chars).text,
      url: c.html_url,
    })),
  };
}

export interface CreateReviewArgs extends PrRef {
  event: ReviewPayload['event'];
  body?: string | undefined;
  comments: DraftComment[];
  dry_run: boolean;
  expected_head_sha?: string | undefined;
}

export async function createReviewTool(ctx: ToolContext, args: CreateReviewArgs) {
  if ((args.event === 'COMMENT' || args.event === 'REQUEST_CHANGES') && !args.body?.trim()) {
    throw new UserInputError(`body is required when event is ${args.event}.`);
  }
  if (!args.dry_run && !ctx.client.hasToken) {
    throw new UserInputError('posting a review needs GITHUB_TOKEN. Run with dry_run: true to preview the payload instead.');
  }

  const [pr, { files }] = await Promise.all([getPullRequest(ctx.client, args), listPullFiles(ctx.client, args)]);
  if (args.expected_head_sha && !pr.head.sha.startsWith(args.expected_head_sha)) {
    throw new UserInputError(
      `the pull request head is now ${pr.head.sha.slice(0, 12)}, not ${args.expected_head_sha}. Re-read the diff before reviewing.`,
    );
  }

  const built = buildReview(files, {
    commitId: pr.head.sha,
    event: args.event,
    body: args.body,
    comments: args.comments,
  });
  const endpoint = `POST /repos/${args.owner}/${args.repo}/pulls/${args.pull_number}/reviews`;

  if (args.dry_run) {
    return {
      dry_run: true,
      would_send: endpoint,
      payload: built.payload,
      mapped_comments: built.mapped,
      rejected_comments: built.rejected,
      note:
        built.rejected.length > 0
          ? 'Some comments do not map onto the diff and would be dropped. Fix them before posting.'
          : 'Nothing was posted. Call again with dry_run: false (requires GITHUB_TOKEN) to submit.',
    };
  }

  if (built.rejected.length > 0) {
    throw new UserInputError(
      `refusing to post: ${built.rejected.length} comment(s) do not map onto the diff: ${built.rejected
        .map((r) => `${r.path}:${r.line} (${r.reason})`)
        .join('; ')}`,
    );
  }
  const review = await createReview(ctx.client, args, built.payload);
  return {
    dry_run: false,
    review_id: review.id,
    state: review.state,
    url: review.html_url,
    comments_posted: built.payload.comments.length,
  };
}
