import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acquireRunSlot,
  buildDelegateArgs,
  buildForkArgs,
  buildResumeArgs,
  buildReviewArgs,
  formatToolOutput,
  parseCodexJsonl,
  runProcess,
  tryParseJsonObject,
} from './.build/codex.js';
import { isSafeFlagValue, MAX_ACTIVE_WORKTREES } from './.build/validation.js';
import {
  captureWorktreeChanges,
  createForkWorktree,
  getActiveWorktree,
  listActiveWorktrees,
  removeForkWorktree,
} from './.build/worktree.js';

test('isSafeFlagValue rejects leading dashes and control characters', () => {
  assert.equal(isSafeFlagValue('gpt-6.2-sol'), true);
  assert.equal(isSafeFlagValue('01a245e0-2eca-7083-b9b5-97b7219b89f1'), true);
  assert.equal(isSafeFlagValue('-c'), false);
  assert.equal(isSafeFlagValue('--dangerously-bypass-approvals-and-sandbox'), false);
  assert.equal(isSafeFlagValue('foo\nbar'), false);
  assert.equal(isSafeFlagValue('foo\0bar'), false);
  assert.equal(isSafeFlagValue(''), false);
});

test('buildDelegateArgs uses read-only defaults, outputSchemaPath, and stdin marker', () => {
  const args = buildDelegateArgs({
    cwd: '/tmp/ws',
    sandbox: 'read-only',
    worktree: false,
    ephemeral: false,
    skipGitRepoCheck: true,
    outputSchemaPath: '/tmp/schema.json',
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
    '--output-schema',
    '/tmp/schema.json',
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

test('buildResumeArgs clamps sandbox_mode, supports outputSchemaPath, and omits unsupported flags', () => {
  const args = buildResumeArgs({
    sessionId: '01a245e0-2eca-7083-b9b5-97b7219b89f1',
    sandbox: 'read-only',
    worktree: false,
    ephemeral: true,
    skipGitRepoCheck: true,
    outputSchemaPath: '/tmp/schema.json',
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
    '--output-schema',
    '/tmp/schema.json',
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

test('buildForkArgs clamps sandbox_mode, includes --output-schema, and validates sessionId', () => {
  const args = buildForkArgs({
    sessionId: '01a245e0-2eca-7083-b9b5-97b7219b89f1',
    sandbox: 'workspace-write',
    ephemeral: true,
    skipGitRepoCheck: false,
    outputSchemaPath: '/tmp/judgment.json',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
  });
  assert.deepEqual(args, [
    'exec',
    'fork',
    '-c',
    'sandbox_mode="workspace-write"',
    '--json',
    '--ephemeral',
    '--output-schema',
    '/tmp/judgment.json',
    '-m',
    'gpt-6.2-sol',
    '-c',
    'model_reasoning_effort="high"',
    '01a245e0-2eca-7083-b9b5-97b7219b89f1',
    '-',
  ]);
  assert.equal(args.includes('-C'), false);
  assert.equal(args.includes('--sandbox'), false);

  assert.throws(
    () =>
      buildForkArgs({
        sessionId: '-bad',
        sandbox: 'read-only',
        ephemeral: true,
        skipGitRepoCheck: false,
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

test('parseCodexJsonl and tryParseJsonObject parse events and structured JSON', () => {
  const sample = [
    '2026-12-05T11:03:32Z ERROR codex_api: websocket failed',
    '{"type":"thread.started","thread_id":"01a245df-9850-7e21-a353-d4ec62652299"}',
    '{"type":"turn.started"}',
    '{"type":"error","message":"Reconnecting... 2/5"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Falling back from WebSockets to HTTPS transport."}}',
    '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"{\\"status\\":\\"ready_for_review\\",\\"summary\\":\\"ok\\"}"}}',
    '{"type":"turn.completed","usage":{"input_tokens":31751,"cached_input_tokens":7296,"output_tokens":9}}',
  ].join('\n');

  const parsed = parseCodexJsonl(sample);
  assert.equal(parsed.threadId, '01a245df-9850-7e21-a353-d4ec62652299');
  assert.deepEqual(tryParseJsonObject(parsed.finalMessage), { status: 'ready_for_review', summary: 'ok' });
  assert.equal(parsed.warnings.length, 2);
  assert.equal(parsed.usage?.output_tokens, 9);
  assert.equal(parsed.parsedEventCount, 6);

  const formatted = formatToolOutput(
    { exitCode: 0, stdout: sample, stderr: '', timedOut: false, truncated: false },
    parsed,
    { action: 'fork_eval', sandbox: 'workspace-write', cwd: '/tmp', worktree: true, timeoutSeconds: 60 },
    'text',
  );
  assert.equal(formatted.isError, false);
  assert.match(formatted.text, /action=fork_eval/);
  assert.match(formatted.text, /thread_id=01a245df-9850-7e21-a353-d4ec62652299/);
});

test('acquireRunSlot enforces concurrency cap and releases cleanly', () => {
  const release1 = acquireRunSlot(2);
  const release2 = acquireRunSlot(2);
  assert.throws(() => acquireRunSlot(2), /Concurrent Codex worker limit reached/);
  release1();
  release1(); // idempotent release
  const release3 = acquireRunSlot(2);
  release2();
  release3();
});

test('managed fork worktree creates isolated baseline, captures tracked+untracked diffs, and deletes cleanly', async () => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'codex-wt-test-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await writeFile(path.join(repoDir, 'app.txt'), 'line1\n', 'utf8');
    execFileSync('git', ['add', 'app.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    // Local uncommitted change in main repo
    await writeFile(path.join(repoDir, 'app.txt'), 'line1\nlocal-uncommitted\n', 'utf8');

    const wt = await createForkWorktree(repoDir, { includeUncommitted: true });
    assert.equal(wt.appliedUncommitted, true);
    assert.ok(await getActiveWorktree(wt.worktreeId));
    const reloadedWorktreeModule = await import(`./.build/worktree.js?reload=${Date.now()}`);
    assert.deepEqual(await reloadedWorktreeModule.getActiveWorktree(wt.worktreeId), wt);

    // Modify tracked file and create an untracked file inside disposable worktree
    await writeFile(path.join(wt.worktreePath, 'app.txt'), 'line1\nlocal-uncommitted\nfork-change\n', 'utf8');
    await writeFile(path.join(wt.worktreePath, 'new-file.txt'), 'brand new\n', 'utf8');

    const captured = await captureWorktreeChanges(wt.worktreePath, wt.baselineSha);
    assert.deepEqual(captured.changedFiles.sort(), ['app.txt', 'new-file.txt']);
    assert.deepEqual(captured.untrackedFiles, ['new-file.txt']);
    assert.match(captured.diff, /\+fork-change/);
    assert.doesNotMatch(captured.diff, /\+local-uncommitted/); // baseline isolated!
    assert.match(captured.diff, /\+brand new/);
    const invalidWorktreePath = await mkdtemp(path.join(os.tmpdir(), 'codex-wt-invalid-'));
    try {
      await assert.rejects(
        captureWorktreeChanges(invalidWorktreePath, wt.baselineSha),
        /Failed to inspect worktree status/,
      );
    } finally {
      await rm(invalidWorktreePath, { recursive: true, force: true });
    }
    await assert.rejects(
      captureWorktreeChanges(wt.worktreePath, 'missing-baseline'),
      /Failed to capture worktree diff stat/,
    );

    const wtPath = wt.worktreePath;
    const removed = await reloadedWorktreeModule.removeForkWorktree(wt.worktreeId);
    assert.equal(removed.removed, true);
    assert.equal(await getActiveWorktree(wt.worktreeId), undefined);
    assert.equal(existsSync(wtPath), false);

    // Main repo remains completely untouched
    const mainContent = await readFile(path.join(repoDir, 'app.txt'), 'utf8');
    assert.equal(mainContent, 'line1\nlocal-uncommitted\n');
    assert.equal(existsSync(path.join(repoDir, 'new-file.txt')), false);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

test('managed fork worktree limit includes concurrent creations', async () => {
  const existingWorktrees = await listActiveWorktrees();
  const availableSlots = Math.max(0, MAX_ACTIVE_WORKTREES - existingWorktrees.length);
  const repoDirs = await Promise.all(
    Array.from({ length: availableSlots + 1 }, () => mkdtemp(path.join(os.tmpdir(), 'codex-wt-limit-'))),
  );
  const createdWorktrees = [];

  try {
    for (const repoDir of repoDirs) {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      await writeFile(path.join(repoDir, 'app.txt'), 'line1\n', 'utf8');
      execFileSync('git', ['add', 'app.txt'], { cwd: repoDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    }

    const results = await Promise.allSettled(
      repoDirs.map((repoDir) => createForkWorktree(repoDir, { includeUncommitted: false })),
    );
    for (const result of results) {
      if (result.status === 'fulfilled') createdWorktrees.push(result.value);
    }

    assert.equal(createdWorktrees.length, availableSlots);
    if (availableSlots < repoDirs.length) {
      const rejected = results.find((result) => result.status === 'rejected');
      assert.ok(rejected && rejected.status === 'rejected');
      assert.match(String(rejected.reason), /Active managed worktree limit reached/);
    }
  } finally {
    await Promise.all(createdWorktrees.map((worktree) => removeForkWorktree(worktree.worktreeId)));
    await Promise.all(repoDirs.map((repoDir) => rm(repoDir, { recursive: true, force: true })));
  }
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

  if (process.platform === 'win32') {
    const scriptDir = await mkdtemp(path.join(os.tmpdir(), 'codex-spawn-test-'));
    try {
      const scriptPath = path.join(scriptDir, 'codex.cmd');
      await writeFile(scriptPath, '@echo off\r\necho %1\r\n', 'utf8');
      const commandScript = await runProcess(scriptPath, ['windows-cli-ok'], {
        cwd: scriptDir,
        timeoutMs: 5000,
      });
      assert.equal(commandScript.exitCode, 0);
      assert.match(commandScript.stdout, /windows-cli-ok/);
    } finally {
      await rm(scriptDir, { recursive: true, force: true });
    }
  }
});
