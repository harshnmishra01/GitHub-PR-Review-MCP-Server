#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { loadConfig } from './config.js';
import { GitHubClient } from './github/client.js';
import { createServer } from './server.js';
import { VERSION } from './version.js';

async function main(): Promise<void> {
  const client = new GitHubClient(loadConfig(process.env));
  const server = createServer({ client });
  await server.connect(new StdioServerTransport());
  // stdout carries the MCP protocol; log to stderr only.
  console.error(
    `github-pr-review-mcp ${VERSION} running on stdio (${client.hasToken ? 'authenticated' : 'no GITHUB_TOKEN: public repos only, 60 requests/hour'})`,
  );
}

main().catch((err: unknown) => {
  console.error('github-pr-review-mcp failed to start:', err);
  process.exit(1);
});
