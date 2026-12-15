import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { formatError } from './github/errors.js';
import type { GitHubClient } from './github/client.js';
import { reviewPromptText } from './prompts.js';
import {
  analyzePrRiskTool,
  createReviewTool,
  getDiffTool,
  getFileContentTool,
  getPullRequestTool,
  listChangedFilesTool,
  listReviewCommentsTool,
  type ToolContext,
} from './tools/handlers.js';
import { VERSION } from './version.js';

const NAME_RE = /^[A-Za-z0-9_.-]+$/;

const prShape = {
  owner: z.string().min(1).max(100).regex(NAME_RE).describe('Repository owner (user or organization), e.g. "expressjs"'),
  repo: z.string().min(1).max(100).regex(NAME_RE).describe('Repository name, e.g. "express"'),
  pull_number: z.number().int().positive().describe('Pull request number'),
};

const readOnly = { readOnlyHint: true, openWorldHint: true } as const;

function text(value: string): CallToolResult {
  return { content: [{ type: 'text', text: value }] };
}

function json(value: unknown): CallToolResult {
  return text(JSON.stringify(value, null, 2));
}

/** Run a handler and turn any failure into an MCP tool error the model can read. */
async function run(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: formatError(err) }] };
  }
}

export function createServer(deps: { client: GitHubClient }): McpServer {
  const ctx: ToolContext = { client: deps.client };
  const server = new McpServer({ name: 'github-pr-review', version: VERSION });

  server.registerTool(
    'get_pull_request',
    {
      title: 'Get pull request',
      description: 'Metadata for a pull request: title, description, author, state, base/head branches and SHAs, and size stats.',
      inputSchema: {
        ...prShape,
        max_body_chars: z.number().int().min(0).max(20_000).default(4000).describe('Truncate the description to this many characters'),
      },
      annotations: readOnly,
    },
    async (args) => run(async () => json(await getPullRequestTool(ctx, args))),
  );

  server.registerTool(
    'list_changed_files',
    {
      title: 'List changed files',
      description:
        'Files changed in a pull request with status, additions/deletions and flags for generated, lockfile, binary and test files, and whether a patch is available.',
      inputSchema: prShape,
      annotations: readOnly,
    },
    async (args) => run(async () => json(await listChangedFilesTool(ctx, args))),
  );

  server.registerTool(
    'get_diff',
    {
      title: 'Get diff (paginated)',
      description:
        'The pull request diff split into hunks and paged under a token budget. Lines are prefixed with old/new line numbers. ' +
        'Lockfiles, generated and binary files are skipped unless requested. If next_cursor is returned, call again with it and the same arguments.',
      inputSchema: {
        ...prShape,
        paths: z.array(z.string().min(1)).max(100).optional().describe('Only these file paths (includes lockfiles/generated files if listed)'),
        max_tokens: z.number().int().min(500).max(50_000).default(8000).describe('Approximate token budget for this page'),
        cursor: z.string().max(2000).optional().describe('next_cursor from a previous get_diff call'),
        include_low_signal: z.boolean().default(false).describe('Include lockfiles, generated and binary files'),
        line_numbers: z.boolean().default(true).describe('Prefix each diff line with old/new line numbers'),
      },
      annotations: readOnly,
    },
    async (args) => run(async () => text(await getDiffTool(ctx, args))),
  );

  server.registerTool(
    'get_file_content',
    {
      title: 'Get file content',
      description: 'A text file from the repository at a ref (branch, tag or SHA; use the PR head SHA for the proposed version), with line numbers.',
      inputSchema: {
        owner: prShape.owner,
        repo: prShape.repo,
        path: z.string().min(1).max(1000).describe('File path within the repository'),
        ref: z.string().min(1).max(255).optional().describe('Branch, tag or commit SHA. Defaults to the default branch'),
        start_line: z.number().int().min(1).default(1).describe('First line to return (1-based)'),
        max_lines: z.number().int().min(1).max(2000).default(400).describe('Maximum number of lines to return'),
      },
      annotations: readOnly,
    },
    async (args) => run(async () => text(await getFileContentTool(ctx, args))),
  );

  server.registerTool(
    'analyze_pr_risk',
    {
      title: 'Analyze pull request risk',
      description:
        'Deterministic risk heuristics: sensitive paths (auth, migrations, CI, infrastructure, key files), possible secrets in added lines, ' +
        'very large files or hunks, source changes without test changes, and dependency changes. Returns a level, a score and findings.',
      inputSchema: prShape,
      annotations: readOnly,
    },
    async (args) => run(async () => json(await analyzePrRiskTool(ctx, args))),
  );

  server.registerTool(
    'list_review_comments',
    {
      title: 'List review comments',
      description: 'Existing line comments on the pull request (with outdated flags and reply threading) and, optionally, submitted reviews.',
      inputSchema: {
        ...prShape,
        include_reviews: z.boolean().default(true).describe('Also list submitted reviews and their states'),
        max_body_chars: z.number().int().min(50).max(10_000).default(1000).describe('Truncate each comment body'),
      },
      annotations: readOnly,
    },
    async (args) => run(async () => json(await listReviewCommentsTool(ctx, args))),
  );

  server.registerTool(
    'create_review',
    {
      title: 'Create review',
      description:
        'Build a pull request review (summary plus line comments) and validate every comment against the diff. ' +
        'dry_run defaults to true and only returns the payload; posting (dry_run: false) requires GITHUB_TOKEN and is refused if any comment does not map onto the diff.',
      inputSchema: {
        ...prShape,
        event: z.enum(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']).default('COMMENT'),
        body: z.string().max(65_000).optional().describe('Review summary. Required for COMMENT and REQUEST_CHANGES'),
        comments: z
          .array(
            z.object({
              path: z.string().min(1),
              line: z.number().int().positive().describe('Line number: new-file numbering for RIGHT, old-file for LEFT'),
              side: z.enum(['LEFT', 'RIGHT']).optional().describe('RIGHT (default) for added/context lines, LEFT for deleted lines'),
              start_line: z.number().int().positive().optional().describe('First line of a multi-line comment (same hunk)'),
              body: z.string().min(1).max(65_000),
            }),
          )
          .max(100)
          .default([]),
        dry_run: z.boolean().default(true).describe('When true (default), nothing is posted'),
        expected_head_sha: z
          .string()
          .regex(/^[0-9a-f]{7,40}$/)
          .optional()
          .describe('Fail if the PR head is no longer this SHA (guards against reviewing a stale diff)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => run(async () => json(await createReviewTool(ctx, args))),
  );

  server.registerPrompt(
    'review_pull_request',
    {
      title: 'Review a pull request',
      description: 'Step-by-step workflow and checklist for reviewing a GitHub pull request with this server\'s tools.',
      argsSchema: {
        owner: z.string().describe('Repository owner'),
        repo: z.string().describe('Repository name'),
        pull_number: z.string().describe('Pull request number'),
        focus: z.string().optional().describe('Optional area to focus on, e.g. "security" or "performance"'),
      },
    },
    (args) => ({
      messages: [{ role: 'user', content: { type: 'text', text: reviewPromptText(args) } }],
    }),
  );

  return server;
}
