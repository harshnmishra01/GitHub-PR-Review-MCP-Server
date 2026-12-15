/** Text of the `review_pull_request` MCP prompt. */
export function reviewPromptText(args: { owner: string; repo: string; pull_number: string; focus?: string | undefined }): string {
  const pr = `${args.owner}/${args.repo}#${args.pull_number}`;
  const focus = args.focus?.trim() ? `\nPay particular attention to: ${args.focus.trim()}\n` : '';
  return `Review pull request ${pr} using the github-pr-review tools.
${focus}
Workflow
1. get_pull_request: read the title, description, author, base/head and size. Note the head SHA.
2. analyze_pr_risk: note which files the heuristics flag and why. Treat flags as places to look, not verdicts.
3. list_changed_files: decide the reading order. Skip lockfiles, generated and binary files unless they matter.
4. get_diff: read the diff page by page. If next_cursor is set, call again with it until the diff is done.
5. get_file_content (ref = head SHA): open surrounding code when a hunk is not understandable on its own.
6. list_review_comments: do not repeat points other reviewers already made.
7. create_review with dry_run: true first. Check rejected_comments, fix them, then show the user the draft.
   Only post (dry_run: false) if the user explicitly asks you to.

Checklist
- Correctness: logic errors, off-by-one, null/undefined handling, error paths, concurrency and ordering.
- Security: injection, authn/authz checks, secrets in code or logs, unsafe deserialization, SSRF, path traversal.
- Data: migrations are reversible and safe on large tables; no silent data loss; transactions where needed.
- API and compatibility: breaking changes to public interfaces, config or wire formats are intentional and documented.
- Tests: new behaviour and bug fixes are covered; tests assert behaviour rather than implementation details.
- Performance: no N+1 queries, unbounded loops or allocations, or blocking calls on hot paths.
- Readability: names, structure and comments make the change easy to maintain; no dead code.
- Dependencies and CI: new or upgraded packages are justified; CI changes do not widen permissions or leak secrets.

Writing the review
- Comment only on lines in the diff. Use new-file line numbers with side RIGHT, old-file numbers with side LEFT.
- Each comment: what is wrong, why it matters, and a concrete suggestion. Mark nits as "nit:".
- Summary: overall assessment, blocking issues first, then suggestions. Say what you did not check.
- Choose event REQUEST_CHANGES only for blocking issues; otherwise COMMENT. Do not APPROVE unless asked.`;
}
