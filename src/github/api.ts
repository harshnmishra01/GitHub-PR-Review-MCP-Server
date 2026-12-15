import type { GitHubClient } from './client.js';
import { RAW_ACCEPT } from './client.js';
import { UserInputError } from './errors.js';
import type { GhPullFile, GhPullRequest, GhReview, GhReviewComment, PrRef } from './types.js';

const enc = encodeURIComponent;

function prPath(ref: PrRef): string {
  return `/repos/${enc(ref.owner)}/${enc(ref.repo)}/pulls/${ref.pull_number}`;
}

export async function getPullRequest(client: GitHubClient, ref: PrRef): Promise<GhPullRequest> {
  return (await client.get<GhPullRequest>(prPath(ref))).data;
}

/** GitHub returns at most 3,000 files for a pull request (30 pages of 100). */
export async function listPullFiles(
  client: GitHubClient,
  ref: PrRef,
): Promise<{ files: GhPullFile[]; truncated: boolean }> {
  const { items, truncated } = await client.paginate<GhPullFile>(`${prPath(ref)}/files`, { maxPages: 30 });
  return { files: items, truncated };
}

export async function listReviewComments(
  client: GitHubClient,
  ref: PrRef,
  maxPages: number,
): Promise<{ comments: GhReviewComment[]; truncated: boolean }> {
  const { items, truncated } = await client.paginate<GhReviewComment>(`${prPath(ref)}/comments`, { maxPages });
  return { comments: items, truncated };
}

export async function listReviews(client: GitHubClient, ref: PrRef): Promise<GhReview[]> {
  return (await client.paginate<GhReview>(`${prPath(ref)}/reviews`, { maxPages: 3 })).items;
}

export async function getFileContent(
  client: GitHubClient,
  args: { owner: string; repo: string; path: string; ref?: string | undefined },
): Promise<string> {
  const cleanPath = args.path.replace(/^\/+/, '');
  if (cleanPath === '' || cleanPath.split('/').includes('..')) {
    throw new UserInputError(`"${args.path}" is not a valid repository file path.`);
  }
  const res = await client.getText(
    `/repos/${enc(args.owner)}/${enc(args.repo)}/contents/${cleanPath.split('/').map(enc).join('/')}`,
    { accept: RAW_ACCEPT, query: { ref: args.ref } },
  );
  return res.data;
}

export interface ReviewPayload {
  commit_id: string;
  body?: string;
  event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
  comments: {
    path: string;
    line: number;
    side: 'LEFT' | 'RIGHT';
    start_line?: number;
    start_side?: 'LEFT' | 'RIGHT';
    body: string;
  }[];
}

export async function createReview(
  client: GitHubClient,
  ref: PrRef,
  payload: ReviewPayload,
): Promise<{ id: number; html_url: string; state: string }> {
  return (await client.post<{ id: number; html_url: string; state: string }>(`${prPath(ref)}/reviews`, payload)).data;
}
