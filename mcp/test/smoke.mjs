import assert from 'node:assert/strict';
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
const client = new Client({ name: 'codex-mcp-smoke-test', version: '0.1.0' });

try {
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(
    tools.tools.map((tool) => tool.name).sort(),
    ['codex_check', 'codex_delegate', 'codex_resume', 'codex_review'],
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

  if (!protocolOnly) {
    const check = await client.callTool({ name: 'codex_check', arguments: {} });
    assert.notEqual(check.isError, true);
    assert.equal(check.structuredContent?.available, true);
    assert.equal(check.structuredContent?.authenticated, true);
    assert.match(check.content[0].text, /Codex CLI is available at:/);

    const delegated = await client.callTool({
      name: 'codex_delegate',
      arguments: {
        prompt: 'Reply with exactly: CODEX_MCP_OK. Do not run commands or inspect files.',
        cwd: repoRoot,
        sandbox: 'read-only',
        timeoutSeconds: 120,
      },
    });
    assert.notEqual(delegated.isError, true);
    assert.match(delegated.content[0].text, /CODEX_MCP_OK/);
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
  }

  console.error('Codex MCP smoke test passed');
} finally {
  await client.close();
}
