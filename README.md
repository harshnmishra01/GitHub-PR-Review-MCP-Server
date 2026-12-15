# GitHub PR Review MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) server, written in TypeScript for Node.js, that gives an LLM client (Claude Desktop, Claude Code or any MCP client) the tools it needs to review GitHub pull requests well.

The server does not call an LLM. The client's model does the reviewing; the server gives it a right-sized view of the pull request: a diff paged under a token budget with line numbers, deterministic risk heuristics, file content at any ref, existing review comments, and a review builder that checks every line comment against the diff before anything is posted. No LLM API key is needed, and public pull requests work without a GitHub token.

## Tools

| Tool | What it returns |
| --- | --- |
| `get_pull_request` | Title, description (truncated), author, state, draft/merged, base and head branches and SHAs, labels, requested reviewers, and size stats |
| `list_changed_files` | Every changed file with status, additions/deletions, rename source, and flags: `generated`, `lockfile`, `binary`, `test`, `patch_available` |
| `get_diff` | The diff split into hunks and paged under a `max_tokens` budget, with old/new line numbers on every line. Returns `next_cursor` until the diff is done. Lockfiles, generated and binary files are skipped unless asked for |
| `get_file_content` | A text file at a branch, tag or SHA, with line numbers and a line window (`start_line`, `max_lines`) |
| `analyze_pr_risk` | A risk level (`low`/`medium`/`high`), a 0–100 score and findings from deterministic rules (see below) |
| `list_review_comments` | Existing line comments (with `outdated` and reply threading) and, optionally, submitted reviews |
| `create_review` | Builds a review (summary plus line comments), checks every comment against the diff and reports the ones GitHub would reject. **`dry_run` defaults to `true`** and returns the payload; posting needs `dry_run: false` and `GITHUB_TOKEN` |

It also provides one MCP prompt, `review_pull_request` (`owner`, `repo`, `pull_number`, optional `focus`), which gives the model a workflow (which tools to call, in what order) and a review checklist covering correctness, security, data and migrations, compatibility, tests, performance, readability, dependencies and CI.

## Requirements

- Node.js 20 or newer
- Optional: a GitHub token. Without one you get GitHub's unauthenticated limit of 60 requests per hour and public repositories only.

## Setup

Build from source:

```bash
git clone https://github.com/harshnmishra01/GitHub-PR-Review-MCP-Server.git
cd GitHub-PR-Review-MCP-Server
npm ci          # also builds dist/ through the prepare script
```

The entry point is `dist/index.js`, which the `bin` entry `github-pr-review-mcp` points to. The package is not published to the npm registry; `npx` can run it straight from GitHub:

```bash
npx -y github:harshnmishra01/GitHub-PR-Review-MCP-Server
```

### Claude Desktop

Add the server to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`) and restart Claude Desktop:

```json
{
  "mcpServers": {
    "github-pr-review": {
      "command": "node",
      "args": ["/absolute/path/to/GitHub-PR-Review-MCP-Server/dist/index.js"],
      "env": {
        "GITHUB_TOKEN": "github_pat_..."
      }
    }
  }
}
```

Leave out `env` to use it without a token on public repositories.

### Claude Code

```bash
claude mcp add --env GITHUB_TOKEN=github_pat_... --transport stdio github-pr-review \
  -- node /absolute/path/to/GitHub-PR-Review-MCP-Server/dist/index.js
```

Then ask, for example: *"Review https://github.com/OWNER/REPO/pull/123. Draft the review but don't post it."* Clients that support MCP prompts can also start from `review_pull_request`.

### Token permissions

For a fine-grained personal access token, grant read access to **Contents** and **Pull requests** on the repositories you want to review. Add **Pull requests: write** only if you want the model to be able to post reviews.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `GITHUB_TOKEN` (or `GH_TOKEN`) | unset | Token for private repositories, the 5,000 requests/hour limit, and posting reviews |
| `GITHUB_API_URL` | `https://api.github.com` | API root, e.g. for GitHub Enterprise Server (`https://HOST/api/v3`) |
| `PR_REVIEW_MAX_RATE_LIMIT_WAIT_SECONDS` | `30` | Longest the server will wait for a rate limit to reset before returning an error |
| `PR_REVIEW_CACHE_TTL_SECONDS` | `60` | How long a cached GET response is reused without revalidating |

## Design notes

**Diff chunking.** GitHub returns one `patch` per file. The server parses each patch into hunks, renders every line with its old and new line numbers (the numbers `create_review` needs), and treats each hunk as a unit. A hunk larger than the budget is split into slices; a single line larger than the budget is truncated with a marker. `get_diff` fills a page with units until `max_tokens` (estimated at about 4 characters per token) is reached and always returns at least one unit, so paging always makes progress. The cursor is opaque (base64url JSON) and records the head SHA and a fingerprint of the arguments. If the PR is force-pushed between pages, or the arguments change, the server rejects the cursor instead of silently skipping or repeating hunks.

**Risk heuristics.** `analyze_pr_risk` is deterministic: file paths and regular expressions, no model. Rules:

- `sensitive_path.*`: authentication/security code, database migrations and schema files, CI/CD configuration, infrastructure (Dockerfiles, Compose, Terraform, Kubernetes/Helm), and env/key files
- `secret.possible`: added lines (not deleted ones) matching known token formats (AWS, GitHub, Slack, Google, Stripe, private keys, JWTs) or hard-coded `password`/`api_key`/`secret` assignments. Placeholders and environment lookups are ignored, hits in test files are downgraded, and matched values are redacted in the output
- `size.large_file`, `size.large_hunk`, `size.large_pr`, `diff.unavailable` (GitHub sent no patch)
- `tests.missing`: source files changed and no test files changed
- `dependencies.manifest_changed` and `dependencies.lockfile_only`

The score adds a weight (high 30, medium 12, low 4) for each rule that fires, counted once per rule at its worst severity, capped at 100. That way five CI files touched by one dependency bump count as one concern, not five. Any high-severity finding makes the level `high`.

**Rate limits and caching.** The client is a small `fetch` wrapper. GET responses are kept in an in-memory LRU cache with their `ETag`/`Last-Modified` and are served without a request for `PR_REVIEW_CACHE_TTL_SECONDS`. After that they are revalidated with `If-None-Match`, and a `304` is served from the cache. A typical review calls several tools that need the same PR and file list, so this saves requests. On `403`/`429` the client reads `retry-after` (secondary limits) or `x-ratelimit-remaining`/`x-ratelimit-reset` (primary limits). If the wait is within the configured cap it sleeps and retries; otherwise it returns an error that says when the limit resets and, without a token, suggests setting one. 5xx responses and network errors on GETs are retried up to 3 times with exponential backoff and jitter. POSTs are never retried on 5xx, so a review cannot be posted twice.

**Dry-run safety.** `create_review` defaults to `dry_run: true` and returns the exact payload it would send. Before sending, every comment is checked against the diff: the file must be in the PR, the line must be an added or context line (RIGHT) or a deleted or context line (LEFT), and a multi-line range must stay inside one hunk. Unmappable comments are listed with a reason in a dry run, and a real post is refused while any remain, instead of failing with GitHub's HTTP 422. The review is pinned to the head SHA the server read (`commit_id`), and `expected_head_sha` lets the model refuse to post if the PR moved after it read the diff. Posting also requires a token.

**Errors for the model.** Tool failures come back as MCP tool errors (`isError: true`) with GitHub's message and a hint, for example that a 404 on a private repository needs a token, or that a comment line is not in the diff. Input is validated with zod schemas before any request is made.

## Development

```bash
npm ci
npm run lint        # ESLint (typescript-eslint, strict type-checked rules)
npm run typecheck   # tsc --noEmit, strict mode
npm test            # Vitest: unit tests plus an MCP client/server integration test
npm run build       # compile to dist/
npm run smoke       # build, then call every tool against a real public PR over stdio
```

The tests make no network calls. HTTP is mocked with [msw](https://mswjs.io), using responses recorded from the public API for [expressjs/express#7459](https://github.com/expressjs/express/pull/7459) (`test/fixtures/`). The integration test connects the SDK's `Client` to the server through an in-memory transport and calls every tool and the prompt. `scripts/smoke.ts` starts `dist/index.js` as a child process, connects over stdio, and calls every tool against a real PR (by default expressjs/express#7459; pass `owner repo number` to choose another). It uses about five API requests and runs `create_review` as a dry run only.

CI (GitHub Actions) runs install, lint, typecheck, tests and build on Node 20 and 22, then checks that the built server answers an MCP `initialize` request over stdio.

## Limitations

- The risk rules are heuristics based on paths and patterns. They miss secrets in unusual formats and flag some harmless files. Treat them as pointers, not verdicts.
- Token counts are estimated (about 4 characters per token), not computed with a model tokenizer.
- GitHub limits what this server can see: at most 3,000 files per PR, and no patch for very large or binary files. Those files cannot be read through `get_diff` or receive line comments; the tools report them instead of hiding them.
- Uses the REST API only, so review-thread resolution state (GraphQL-only) is not shown.
- The cache is in memory and per process. Unauthenticated conditional requests that return `304` still count against GitHub's rate limit; with a token they do not.
- Tested against github.com. GitHub Enterprise Server should work through `GITHUB_API_URL`, but has not been tested.
- Not published to the npm registry.

## License

MIT
