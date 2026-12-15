/**
 * End-to-end smoke test: starts the built server (dist/index.js) as a child
 * process, connects to it over stdio with the MCP SDK client, and calls every
 * tool against a real public pull request on github.com.
 *
 *   npm run build && npx tsx scripts/smoke.ts [owner] [repo] [number]
 *
 * Works without GITHUB_TOKEN (about 5 API requests). create_review runs as a
 * dry run only: this script never posts anything.
 */
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const [owner = 'expressjs', repo = 'express', numberArg = '7459'] = process.argv.slice(2);
const pr = { owner, repo, pull_number: Number(numberArg) };

type ToolResult = Awaited<ReturnType<Client['callTool']>>;

function textOf(result: ToolResult): string {
  return (result.content as { text?: string }[]).map((c) => c.text ?? '').join('\n');
}

let failures = 0;

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const started = Date.now();
  const result = await client.callTool({ name, arguments: args });
  const ms = Date.now() - started;
  if (result.isError) {
    failures++;
    console.log(`\n[FAIL] ${name} (${ms} ms)\n${textOf(result)}`);
    return '';
  }
  console.log(`\n[ok] ${name} (${ms} ms)`);
  return textOf(result);
}

async function main(): Promise<void> {
  const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const env: Record<string, string> = { ...getDefaultEnvironment() };
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_API_URL']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: 'inherit' });
  const client = new Client({ name: 'smoke-test', version: '0.0.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  console.log(`Connected over stdio. Tools: ${tools.map((t) => t.name).join(', ')}`);
  console.log(`Target: https://github.com/${owner}/${repo}/pull/${pr.pull_number}`);

  const prJson = await call(client, 'get_pull_request', pr);
  const meta = prJson
    ? (JSON.parse(prJson) as { title: string; state: string; merged: boolean; author: string; head: { sha: string }; stats: unknown })
    : null;
  if (meta) {
    console.log(`  "${meta.title}" by ${meta.author}; state=${meta.state} merged=${meta.merged} head=${meta.head.sha.slice(0, 12)}`);
    console.log(`  stats: ${JSON.stringify(meta.stats)}`);
  }

  const filesJson = await call(client, 'list_changed_files', pr);
  if (filesJson) {
    const out = JSON.parse(filesJson) as { files: { path: string; status: string; additions: number; deletions: number; test: boolean; lockfile: boolean; generated: boolean; binary: boolean }[] };
    for (const f of out.files) {
      const flags = (['test', 'lockfile', 'generated', 'binary'] as const).filter((k) => f[k]);
      console.log(`  ${f.status.padEnd(8)} ${f.path} +${f.additions} -${f.deletions}${flags.length ? ` [${flags.join(',')}]` : ''}`);
    }
  }

  // Small budget on purpose, to exercise cursor pagination.
  let cursor: string | undefined;
  let pages = 0;
  let firstAddedLine: { path: string; line: number } | null = null;
  do {
    const text = await call(client, 'get_diff', { ...pr, max_tokens: 500, ...(cursor ? { cursor } : {}) });
    if (!text) break;
    pages++;
    const lines = text.split('\n');
    console.log(`  page ${pages}: ${lines[0] ?? ''}`);
    let currentPath = '';
    for (const l of lines) {
      const file = /^=== (.+) \(\w+\) ===$/.exec(l);
      if (file?.[1]) currentPath = file[1];
      const added = /^ {5} +(\d+) \+/.exec(l);
      if (!firstAddedLine && added?.[1] && currentPath) firstAddedLine = { path: currentPath, line: Number(added[1]) };
    }
    cursor = /^next_cursor: (\S+) {2}/m.exec(text)?.[1];
  } while (cursor && pages < 20);
  console.log(`  read the whole diff in ${pages} page(s)`);

  const riskJson = await call(client, 'analyze_pr_risk', pr);
  if (riskJson) {
    const risk = JSON.parse(riskJson) as { level: string; score: number; findings: { rule: string; severity: string; path?: string }[] };
    console.log(`  level=${risk.level} score=${risk.score} findings=${risk.findings.length}`);
    for (const f of risk.findings) console.log(`    ${f.severity} ${f.rule}${f.path ? ` ${f.path}` : ''}`);
  }

  if (firstAddedLine && meta) {
    const content = await call(client, 'get_file_content', {
      owner,
      repo,
      path: firstAddedLine.path,
      ref: meta.head.sha,
      start_line: firstAddedLine.line,
      max_lines: 3,
    });
    console.log(content.split('\n').map((l) => `  ${l}`).join('\n'));
  }

  const commentsJson = await call(client, 'list_review_comments', pr);
  if (commentsJson) {
    const c = JSON.parse(commentsJson) as { comment_count: number; reviews?: unknown[] };
    console.log(`  review comments=${c.comment_count} reviews=${c.reviews?.length ?? 0}`);
  }

  if (firstAddedLine) {
    const reviewJson = await call(client, 'create_review', {
      ...pr,
      body: 'Smoke test draft review (dry run, not posted).',
      comments: [
        { ...firstAddedLine, body: 'Example comment on an added line.' },
        { path: firstAddedLine.path, line: 999_999, body: 'This line is not in the diff and must be rejected.' },
      ],
    });
    if (reviewJson) {
      const r = JSON.parse(reviewJson) as {
        dry_run: boolean;
        would_send: string;
        payload: { commit_id: string; comments: unknown[] };
        mapped_comments: { path: string; line: number; position: number }[];
        rejected_comments: { line: number; reason: string }[];
      };
      console.log(`  dry_run=${r.dry_run} would_send="${r.would_send}" commit_id=${r.payload.commit_id.slice(0, 12)}`);
      for (const m of r.mapped_comments) console.log(`  mapped   ${m.path}:${m.line} -> diff position ${m.position}`);
      for (const x of r.rejected_comments) console.log(`  rejected line ${x.line}: ${x.reason}`);
    }
  } else {
    console.log('\n[skip] create_review: no added line found in the diff');
  }

  await client.close();
  console.log(failures === 0 ? '\nSMOKE TEST PASSED' : `\nSMOKE TEST FAILED (${failures} tool error(s))`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
