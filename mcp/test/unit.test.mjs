import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildDelegateArgs,
  buildResumeArgs,
  buildReviewArgs,
  formatToolOutput,
  parseCodexJsonl,
  runProcess,
} from './.build/codex.js';
import { isSafeFlagValue } from './.build/validation.js';

test('isSafeFlagValue rejects leading dashes and control characters', () => {
  assert.equal(isSafeFlagValue('gpt-6.2-sol'), true);
  assert.equal(isSafeFlagValue('01a245e0-2eca-7083-b9b5-97b7219b89f1'), true);
  assert.equal(isSafeFlagValue('-c'), false);
  assert.equal(isSafeFlagValue('--dangerously-bypass-approvals-and-sandbox'), false);
  assert.equal(isSafeFlagValue('foo\nbar'), false);
  assert.equal(isSafeFlagValue('foo\0bar'), false);
  assert.equal(isSafeFlagValue(''), false);
});

test('buildDelegateArgs uses read-only defaults and stdin prompt marker', () => {
  const args = buildDelegateArgs({
    cwd: '/tmp/ws',
    sandbox: 'read-only',
    worktree: false,
    ephemeral: false,
    skipGitRepoCheck: true,
  });
  assert.deepEqual(args, [
    'exec',
    '--sandbox',
    'read-only',
    '--json',
    '--color',
    'never',
    '-C',
    '/tmp/ws',
    '--skip-git-repo-check',
    '-',
  ]);
});

test('buildDelegateArgs rejects addDirs unless workspace-write and handles worktree', () => {
  assert.throws(
    () =>
      buildDelegateArgs({
        cwd: '/tmp/ws',
        sandbox: 'read-only',
        worktree: false,
        ephemeral: false,
        skipGitRepoCheck: true,
        addDirs: ['/tmp/extra'],
      }),
    /addDirs is only permitted/,
  );

  const args = buildDelegateArgs({
    cwd: '/tmp/repo',
    sandbox: 'workspace-write',
    worktree: true,
    ephemeral: true,
    skipGitRepoCheck: true,
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    profile: 'dev',
    addDirs: ['/tmp/shared'],
    images: ['/tmp/screen.png'],
  });
  assert.equal(args.includes('--skip-git-repo-check'), false);
  assert.equal(args.includes('--worktree'), true);
  assert.equal(args.includes('--ephemeral'), true);
  assert.deepEqual(args.slice(-1), ['-']);
  assert.ok(args.includes('--add-dir'));
  assert.ok(args.includes('-i'));
});

test('buildResumeArgs clamps sandbox_mode and omits unsupported flags', () => {
  const args = buildResumeArgs({
    sessionId: '01a245e0-2eca-7083-b9b5-97b7219b89f1',
    sandbox: 'read-only',
    worktree: false,
    ephemeral: true,
    skipGitRepoCheck: true,
    model: 'gpt-6.2-sol',
    reasoningEffort: 'medium',
  });
  assert.deepEqual(args, [
    'exec',
    'resume',
    '-c',
    'sandbox_mode="read-only"',
    '--json',
    '--skip-git-repo-check',
    '--ephemeral',
    '-m',
    'gpt-6.2-sol',
    '-c',
    'model_reasoning_effort="medium"',
    '01a245e0-2eca-7083-b9b5-97b7219b89f1',
    '-',
  ]);
  assert.equal(args.includes('--sandbox'), false);
  assert.equal(args.includes('-C'), false);
  assert.equal(args.includes('--color'), false);

  assert.throws(
    () =>
      buildResumeArgs({
        sessionId: '--last',
        sandbox: 'read-only',
        worktree: false,
        ephemeral: false,
        skipGitRepoCheck: true,
      }),
    /Invalid sessionId/,
  );
});

test('buildReviewArgs enforces target mutual exclusion and locks read-only', () => {
  const def = buildReviewArgs({ ephemeral: false, skipGitRepoCheck: false });
  assert.deepEqual(def.args, ['exec', 'review', '-c', 'sandbox_mode="read-only"', '--json', '--uncommitted']);
  assert.equal(def.stdinPrompt, undefined);

  const custom = buildReviewArgs({
    prompt: 'Check auth edge cases',
    title: 'Auth audit',
    ephemeral: true,
    skipGitRepoCheck: true,
  });
  assert.equal(custom.stdinPrompt, 'Check auth edge cases');
  assert.ok(custom.args.includes('--title'));
  assert.equal(custom.args.at(-1), '-');

  assert.throws(
    () =>
      buildReviewArgs({
        uncommitted: true,
        prompt: 'Cannot combine',
        ephemeral: false,
        skipGitRepoCheck: false,
      }),
    /mutually exclusive/,
  );

  assert.throws(
    () =>
      buildReviewArgs({
        base: 'main',
        commit: 'HEAD',
        ephemeral: false,
        skipGitRepoCheck: false,
      }),
    /mutually exclusive/,
  );
});

test('parseCodexJsonl extracts threadId, agent_message, warnings, and usage despite noise', () => {
  const sample = [
    '2026-12-05T11:03:32Z ERROR codex_api: websocket failed',
    '{"type":"thread.started","thread_id":"01a245df-9850-7e21-a353-d4ec62652299"}',
    '{"type":"turn.started"}',
    '{"type":"error","message":"Reconnecting... 2/5"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Falling back from WebSockets to HTTPS transport."}}',
    '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"CODEX_PROBE_OK"}}',
    '{"type":"turn.completed","usage":{"input_tokens":31751,"cached_input_tokens":7296,"output_tokens":9}}',
  ].join('\n');

  const parsed = parseCodexJsonl(sample);
  assert.equal(parsed.threadId, '01a245df-9850-7e21-a353-d4ec62652299');
  assert.equal(parsed.finalMessage, 'CODEX_PROBE_OK');
  assert.equal(parsed.warnings.length, 2);
  assert.equal(parsed.usage?.output_tokens, 9);
  assert.equal(parsed.parsedEventCount, 6);

  const formatted = formatToolOutput(
    { exitCode: 0, stdout: sample, stderr: '', timedOut: false, truncated: false },
    parsed,
    { action: 'delegate', sandbox: 'read-only', cwd: '/tmp', worktree: false, timeoutSeconds: 60 },
    'text',
  );
  assert.equal(formatted.isError, false);
  assert.match(formatted.text, /^CODEX_PROBE_OK/);
  assert.match(formatted.text, /thread_id=01a245df-9850-7e21-a353-d4ec62652299/);
});

test('runProcess handles stdin piping, truncation, and timeouts', async () => {
  const echo = await runProcess(
    process.execPath,
    ['-e', 'let d=""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => process.stdout.write(d.toUpperCase()));'],
    { cwd: process.cwd(), timeoutMs: 5000, stdinText: 'hello codex' },
  );
  assert.equal(echo.exitCode, 0);
  assert.equal(echo.stdout, 'HELLO CODEX');

  const capped = await runProcess(
    process.execPath,
    ['-e', 'process.stdout.write("A".repeat(200));'],
    { cwd: process.cwd(), timeoutMs: 5000, maxOutputBytes: 50 },
  );
  assert.equal(capped.truncated, true);
  assert.equal(capped.stdout.length, 50);

  const timedOut = await runProcess(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 5000);'],
    { cwd: process.cwd(), timeoutMs: 50 },
  );
  assert.equal(timedOut.timedOut, true);
});
