import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const serverPath = process.env.CODEX_MCP_SERVER_PATH
  ? path.resolve(process.env.CODEX_MCP_SERVER_PATH)
  : path.resolve(here, '../dist/server.cjs');
const protocolOnly = process.argv.includes('--protocol-only');

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
});
const client = new Client({ name: 'codex-mcp-smoke-test', version: '0.2.0' });

try {
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(
    tools.tools.map((tool) => tool.name).sort(),
    [
      'codex_check',
      'codex_cleanup_worktree',
      'codex_delegate',
      'codex_fork_eval',
      'codex_resume',
      'codex_review',
    ],
  );

  // Protocol-level validation: codex_review rejects conflicting targets cleanly.
  const badReview = await client.callTool({
    name: 'codex_review',
    arguments: {
      cwd: repoRoot,
      uncommitted: true,
      prompt: 'Conflicting target',
    },
  });
  assert.equal(badReview.isError, true);

  // Protocol-level validation: codex_cleanup_worktree rejects unknown worktreeId cleanly.
  const badCleanup = await client.callTool({
    name: 'codex_cleanup_worktree',
    arguments: {
      worktreeId: 'wt-does-not-exist',
    },
  });
  assert.equal(badCleanup.isError, true);

  if (!protocolOnly) {
    const check = await client.callTool({ name: 'codex_check', arguments: {} });
    assert.notEqual(check.isError, true);
    assert.equal(check.structuredContent?.available, true);
    assert.equal(check.structuredContent?.authenticated, true);
    assert.equal(check.structuredContent?.authMode, 'inherit');
    assert.match(check.content[0].text, /Codex CLI is available at:/);

    const progressEvents = [];
    const delegated = await client.callTool(
      {
        name: 'codex_delegate',
        arguments: {
          prompt: 'Reply with exactly: CODEX_MCP_OK. Do not run commands or inspect files.',
          cwd: repoRoot,
          sandbox: 'read-only',
          timeoutSeconds: 120,
        },
      },
      {
        onprogress: (p) => progressEvents.push(p),
      },
    );
    assert.notEqual(delegated.isError, true);
    assert.match(delegated.content[0].text, /CODEX_MCP_OK/);
    assert.match(delegated.content[0].text, /read_only=clean/);
    assert.equal(delegated.structuredContent?.readOnlyViolation, false);
    assert.ok(progressEvents.length >= 1, `Expected >=1 progress notification, got ${progressEvents.length}`);
    const threadId = delegated.structuredContent?.threadId;
    assert.equal(typeof threadId, 'string');
    assert.ok(threadId.length > 0);

    const resumed = await client.callTool({
      name: 'codex_resume',
      arguments: {
        sessionId: threadId,
        prompt: 'Reply with exactly: CODEX_RESUME_OK. Do not run commands or inspect files.',
        cwd: repoRoot,
        sandbox: 'read-only',
        timeoutSeconds: 120,
      },
    });
    assert.notEqual(resumed.isError, true);
    assert.match(resumed.content[0].text, /CODEX_RESUME_OK/);

    const worktreeListBefore = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });

    const forkEval = await client.callTool({
      name: 'codex_fork_eval',
      arguments: {
        prompt:
          'Do not run commands or modify any files. Return a JSON judgment with status "ready_for_review", confidence "high", summary "FORK_EVAL_OK", rationale "smoke check", empty verification array, and empty risks array.',
        cwd: repoRoot,
        sandbox: 'read-only',
        cleanup: true,
        structuredJudgment: true,
        ephemeral: true,
        timeoutSeconds: 120,
      },
    });
    assert.notEqual(forkEval.isError, true);
    assert.equal(forkEval.structuredContent?.cleanedUp, true);
    assert.ok(
      ['ready_for_review', 'needs_decision', 'blocked'].includes(
        forkEval.structuredContent?.judgment?.status,
      ),
    );

    const worktreeListAfter = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(worktreeListAfter, worktreeListBefore);
  }

  console.error('Codex MCP smoke test passed');
} finally {
  await client.close();
}
