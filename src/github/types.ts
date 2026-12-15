/** The subset of GitHub REST API objects this server reads. */

export interface GhUser {
  login: string;
  type?: string;
}

export interface GhBranchRef {
  ref: string;
  sha: string;
  label?: string;
  repo: { full_name: string } | null;
}

export interface GhPullRequest {
  number: number;
  title: string;
  state: 'open' | 'closed';
  draft?: boolean;
  merged?: boolean;
  merged_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
  html_url: string;
  body: string | null;
  user: GhUser | null;
  author_association?: string;
  base: GhBranchRef;
  head: GhBranchRef;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  commits?: number;
  comments?: number;
  review_comments?: number;
  mergeable_state?: string;
  labels?: { name: string }[];
  requested_reviewers?: GhUser[];
}

export type GhFileStatus = 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';

export interface GhPullFile {
  filename: string;
  status: GhFileStatus;
  additions: number;
  deletions: number;
  changes: number;
  /** Absent for binary files and for diffs too large for the API. */
  patch?: string;
  previous_filename?: string;
}

export interface GhReviewComment {
  id: number;
  path: string;
  body: string;
  user: GhUser | null;
  line?: number | null;
  original_line?: number | null;
  start_line?: number | null;
  side?: 'LEFT' | 'RIGHT' | null;
  in_reply_to_id?: number;
  pull_request_review_id?: number | null;
  commit_id: string;
  created_at: string;
  html_url: string;
}

export interface GhReview {
  id: number;
  user: GhUser | null;
  state: string;
  body: string | null;
  submitted_at?: string | null;
  html_url: string;
}

export interface PrRef {
  owner: string;
  repo: string;
  pull_number: number;
}
