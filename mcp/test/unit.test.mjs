import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acquireRunSlot,
  assertNotRecursiveInvocation,
  buildCodexChildEnv,
  buildDelegateArgs,
  buildForkArgs,
  buildResumeArgs,
  buildReviewArgs,
  describeProgressEvent,
  formatToolOutput,
  parseCodexJsonl,
  resolveRuntimeConfig,
  runProcess,
  tryParseJsonObject,
} from './.build/codex.js';
import { evaluatePathBoundaries, isSafeFlagValue, matchesPathPattern } from './.build/validation.js';
import {
  captureGitStatusSnapshot,
  captureWorkspaceTreeSnapshot,
  captureWorktreeChanges,
  createForkWorktree,
  diffWorkspaceTreeSnapshots,
  getActiveWorktree,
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

test('buildDelegateArgs uses read-only defaults, outputSchemaPath, forceOpenAiProvider, and stdin marker', () => {
  const args = buildDelegateArgs({
    cwd: '/tmp/ws',
    sandbox: 'read-only',
    worktree: false,
    ephemeral: false,
    skipGitRepoCheck: true,
    outputSchemaPath: '/tmp/schema.json',
    forceOpenAiProvider: true,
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
    '-c',
    'model_provider="openai"',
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
    forceOpenAiProvider: true,
    addDirs: ['/tmp/shared'],
    images: ['/tmp/screen.png'],
  });
  assert.equal(args.includes('--skip-git-repo-check'), false);
  assert.equal(args.includes('--worktree'), true);
  assert.equal(args.includes('--ephemeral'), true);
  assert.equal(args.includes('model_provider="openai"'), true);
  assert.deepEqual(args.slice(-1), ['-']);
  assert.ok(args.includes('--add-dir'));
  assert.ok(args.includes('-i'));
});

test('buildResumeArgs clamps sandbox_mode, supports outputSchemaPath and forceOpenAiProvider, and omits unsupported flags', () => {
  const args = buildResumeArgs({
    sessionId: '01a245e0-2eca-7083-b9b5-97b7219b89f1',
    sandbox: 'read-only',
    worktree: false,
    ephemeral: true,
    skipGitRepoCheck: true,
    outputSchemaPath: '/tmp/schema.json',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'medium',
    forceOpenAiProvider: true,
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
    '-c',
    'model_provider="openai"',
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

test('buildForkArgs clamps sandbox_mode, includes --output-schema and provider, and validates sessionId', () => {
  const args = buildForkArgs({
    sessionId: '01a245e0-2eca-7083-b9b5-97b7219b89f1',
    sandbox: 'workspace-write',
    ephemeral: true,
    skipGitRepoCheck: false,
    outputSchemaPath: '/tmp/judgment.json',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    forceOpenAiProvider: true,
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
    '-c',
    'model_provider="openai"',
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
  const def = buildReviewArgs({ ephemeral: false, skipGitRepoCheck: false, forceOpenAiProvider: true });
  assert.deepEqual(def.args, [
    'exec',
    'review',
    '-c',
    'sandbox_mode="read-only"',
    '--json',
    '-c',
    'model_provider="openai"',
    '--uncommitted',
  ]);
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

test('resolveRuntimeConfig, buildCodexChildEnv, and assertNotRecursiveInvocation enforce defaults and guardrails', () => {
  const defaultCfg = resolveRuntimeConfig({});
  assert.equal(defaultCfg.authMode, 'inherit');
  assert.equal(defaultCfg.defaultModel, undefined);
  assert.equal(defaultCfg.defaultReasoningEffort, undefined);

  const subCfg = resolveRuntimeConfig({
    CODEX_DEFAULT_MODEL: 'gpt-6.2-sol',
    CODEX_DEFAULT_REASONING_EFFORT: 'high',
    CODEX_AUTH_MODE: 'subscription',
  });
  assert.equal(subCfg.defaultModel, 'gpt-6.2-sol');
  assert.equal(subCfg.defaultReasoningEffort, 'high');
  assert.equal(subCfg.authMode, 'subscription');

  const invalidCfg = resolveRuntimeConfig({
    CODEX_DEFAULT_MODEL: '--bad-flag',
    CODEX_DEFAULT_REASONING_EFFORT: 'bogus',
    CODEX_AUTH_MODE: 'api-key',
  });
  assert.equal(invalidCfg.defaultModel, undefined);
  assert.equal(invalidCfg.defaultReasoningEffort, undefined);
  assert.equal(invalidCfg.authMode, 'api-key');

  const inheritEnv = buildCodexChildEnv('inherit', {
    OPENAI_API_KEY: 'sk-keep-inherit',
    CODEX_API_KEY: 'sk-codex-inherit',
  });
  assert.deepEqual(inheritEnv.strippedVars, []);
  assert.equal(inheritEnv.env.OPENAI_API_KEY, 'sk-keep-inherit');
  assert.equal(inheritEnv.env.CODEX_API_KEY, 'sk-codex-inherit');
  assert.equal(inheritEnv.env.CODEX_SUBAGENT_ACTIVE, '1');

  const subEnv = buildCodexChildEnv('subscription', {
    PATH: '/usr/bin',
    OPENAI_API_KEY: 'sk-test',
    CODEX_API_KEY: 'sk-codex',
    OPENAI_BASE_URL: 'https://proxy.example',
    OTHER: 'keep',
  });
  assert.deepEqual(subEnv.strippedVars, ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']);
  assert.equal(subEnv.env.OPENAI_API_KEY, undefined);
  assert.equal(subEnv.env.CODEX_API_KEY, undefined);
  assert.equal(subEnv.env.OPENAI_BASE_URL, undefined);
  assert.equal(subEnv.env.OTHER, 'keep');
  assert.equal(subEnv.env.CODEX_SUBAGENT_ACTIVE, '1');

  const apiEnv = buildCodexChildEnv('api-key', { OPENAI_API_KEY: 'sk-keep' });
  assert.deepEqual(apiEnv.strippedVars, []);
  assert.equal(apiEnv.env.OPENAI_API_KEY, 'sk-keep');
  assert.equal(apiEnv.env.CODEX_SUBAGENT_ACTIVE, '1');

  assert.throws(() => assertNotRecursiveInvocation({ CODEX_SUBAGENT_ACTIVE: '1' }), /Recursive codex-subagent/);
  assert.doesNotThrow(() => assertNotRecursiveInvocation({}));
});

test('parseCodexJsonl and tryParseJsonObject parse events, structured JSON, and footer audit tags', () => {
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

  const formattedInherit = formatToolOutput(
    { exitCode: 0, stdout: sample, stderr: '', timedOut: false, truncated: false },
    parsed,
    {
      action: 'fork_eval',
      sandbox: 'workspace-write',
      cwd: '/tmp',
      worktree: true,
      timeoutSeconds: 60,
      authMode: 'inherit',
      readOnlyCheck: 'clean',
      boundaryCheck: 'ok',
    },
    'text',
  );
  assert.equal(formattedInherit.isError, false);
  assert.match(formattedInherit.text, /action=fork_eval/);
  assert.match(formattedInherit.text, /thread_id=01a245df-9850-7e21-a353-d4ec62652299/);
  assert.doesNotMatch(formattedInherit.text, /auth=/);
  assert.match(formattedInherit.text, /read_only=clean/);
  assert.match(formattedInherit.text, /boundary=ok/);

  const formattedSub = formatToolOutput(
    { exitCode: 0, stdout: sample, stderr: '', timedOut: false, truncated: false },
    parsed,
    {
      action: 'delegate',
      sandbox: 'read-only',
      cwd: '/tmp',
      worktree: false,
      timeoutSeconds: 60,
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      authMode: 'subscription',
    },
    'text',
  );
  assert.match(formattedSub.text, /model=gpt-6\.2-sol/);
  assert.match(formattedSub.text, /effort=high/);
  assert.match(formattedSub.text, /auth=subscription/);
});

test('describeProgressEvent maps key Codex JSONL lines to concise progress strings', () => {
  assert.equal(
    describeProgressEvent('{"type":"thread.started","thread_id":"01a245df-9850-7e21-a353-d4ec62652299"}'),
    'Codex thread started (01a245df)',
  );
  assert.equal(describeProgressEvent('{"type":"turn.started"}'), 'Codex turn started');
  assert.equal(
    describeProgressEvent('{"type":"item.completed","item":{"type":"command_execution","command":"pytest -q"}}'),
    'Ran: pytest -q',
  );
  assert.equal(describeProgressEvent('{"type":"item.completed","item":{"type":"file_change"}}'), 'Updated workspace file(s)');
  assert.equal(describeProgressEvent('{"type":"error","message":"warn"}'), undefined);
});

test('evaluatePathBoundaries matches exact paths, directories, and globs accurately', () => {
  assert.equal(matchesPathPattern('src/taskqueue/queue.py', 'src/taskqueue/'), true);
  assert.equal(matchesPathPattern('./src/taskqueue/queue.py', 'src/taskqueue'), true);
  assert.equal(matchesPathPattern('tests/test_queue.py', 'tests/test_*.py'), true);
  assert.equal(matchesPathPattern('tests/unit/test_queue.py', 'tests/**/*.py'), true);
  assert.equal(matchesPathPattern('README.md', 'src/taskqueue/'), false);

  const violations = evaluatePathBoundaries(
    ['src/taskqueue/queue.py', 'tests/test_queue.py', 'src/taskqueue/config.py', 'README.md', 'docs/notes.md'],
    ['src/taskqueue/', 'tests/test_*.py'],
    ['src/taskqueue/config.py', 'README.md'],
  );
  assert.deepEqual(violations, [
    { path: 'src/taskqueue/config.py', reason: 'forbidden', matchedPattern: 'src/taskqueue/config.py' },
    { path: 'README.md', reason: 'forbidden', matchedPattern: 'README.md' },
    { path: 'docs/notes.md', reason: 'outside_allowed' },
  ]);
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

test('workspace net-delta tree snapshots isolate round delta on pre-existing dirty repos without touching HEAD or real index', async () => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'codex-delta-test-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await writeFile(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
    await writeFile(path.join(repoDir, 'b.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', 'a.txt', 'b.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    await writeFile(path.join(repoDir, 'a.txt'), 'v1\ndirty-before\n', 'utf8');
    await writeFile(path.join(repoDir, 'pre-untracked.txt'), 'existing untracked\n', 'utf8');

    const beforeStatus = await captureGitStatusSnapshot(repoDir);
    const snapBefore = await captureWorkspaceTreeSnapshot(repoDir);
    assert.ok(beforeStatus && snapBefore);

    await writeFile(path.join(repoDir, 'b.txt'), 'v1\nround2-edit\n', 'utf8');
    await writeFile(path.join(repoDir, 'round2.txt'), 'new in round2\n', 'utf8');

    const afterStatus = await captureGitStatusSnapshot(repoDir);
    const snapAfter = await captureWorkspaceTreeSnapshot(repoDir);
    assert.ok(afterStatus && snapAfter);
    assert.notEqual(afterStatus.porcelain, beforeStatus.porcelain);

    const delta = await diffWorkspaceTreeSnapshots(repoDir, snapBefore.treeSha, snapAfter.treeSha);
    assert.deepEqual(delta.changedFiles.sort(), ['b.txt', 'round2.txt']);
    assert.match(delta.diffStat, /b\.txt/);
    assert.match(delta.diffStat, /round2\.txt/);
    assert.doesNotMatch(delta.diffStat, /a\.txt/);
    assert.doesNotMatch(delta.diffStat, /pre-untracked\.txt/);

    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.equal(headAfter, headBefore);
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.equal(staged, '');
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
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

    await writeFile(path.join(repoDir, 'app.txt'), 'line1\nlocal-uncommitted\n', 'utf8');

    const wt = await createForkWorktree(repoDir, { includeUncommitted: true });
    assert.equal(wt.appliedUncommitted, true);
    assert.ok(getActiveWorktree(wt.worktreeId));

    await writeFile(path.join(wt.worktreePath, 'app.txt'), 'line1\nlocal-uncommitted\nfork-change\n', 'utf8');
    await writeFile(path.join(wt.worktreePath, 'new-file.txt'), 'brand new\n', 'utf8');

    const captured = await captureWorktreeChanges(wt.worktreePath, wt.baselineSha);
    assert.deepEqual(captured.changedFiles.sort(), ['app.txt', 'new-file.txt']);
    assert.deepEqual(captured.untrackedFiles, ['new-file.txt']);
    assert.match(captured.diff, /\+fork-change/);
    assert.doesNotMatch(captured.diff, /\+local-uncommitted/);
    assert.match(captured.diff, /\+brand new/);

    const wtPath = wt.worktreePath;
    const removed = await removeForkWorktree(wt.worktreeId);
    assert.equal(removed.removed, true);
    assert.equal(getActiveWorktree(wt.worktreeId), undefined);
    assert.equal(existsSync(wtPath), false);

    const mainContent = await readFile(path.join(repoDir, 'app.txt'), 'utf8');
    assert.equal(mainContent, 'line1\nlocal-uncommitted\n');
    assert.equal(existsSync(path.join(repoDir, 'new-file.txt')), false);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

test('runProcess handles stdin piping, incremental line callbacks, truncation, and timeouts', async () => {
  const streamedLines = [];
  const echo = await runProcess(
    process.execPath,
    ['-e', 'let d=""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => process.stdout.write(d.toUpperCase() + "\\nSECOND"));'],
    {
      cwd: process.cwd(),
      timeoutMs: 5000,
      stdinText: 'hello codex',
      onStdoutLine: (line) => streamedLines.push(line),
    },
  );
  assert.equal(echo.exitCode, 0);
  assert.equal(echo.stdout, 'HELLO CODEX\nSECOND');
  assert.deepEqual(streamedLines, ['HELLO CODEX', 'SECOND']);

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
