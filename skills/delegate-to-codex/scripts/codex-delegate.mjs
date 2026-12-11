#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { access, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = '0.2.0';
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_PROMPT_CHARS = 100_000;
const VALID_ACTIONS = ['delegate', 'resume', 'review'];
const VALID_SANDBOXES = ['read-only', 'workspace-write'];
const VALID_FORMATS = ['text', 'jsonl'];
const VALID_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra'];
const VALID_AUTH_MODES = ['inherit', 'subscription', 'api-key'];
const API_ENV_VARS_TO_STRIP = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'];

if (process.env.CODEX_SUBAGENT_ACTIVE === '1') {
  process.stderr.write('Recursive codex-subagent invocation blocked (CODEX_SUBAGENT_ACTIVE=1).\n');
  process.exit(1);
}

function getRuntimeConfig() {
  const defaultModel = process.env.CODEX_DEFAULT_MODEL?.trim();
  const defaultEffort = process.env.CODEX_DEFAULT_REASONING_EFFORT?.trim();
  const rawAuthMode = process.env.CODEX_AUTH_MODE?.trim();
  const authMode = VALID_AUTH_MODES.includes(rawAuthMode) ? rawAuthMode : 'inherit';
  const childEnv = { ...process.env, CODEX_SUBAGENT_ACTIVE: '1' };
  const strippedVars = [];
  if (authMode === 'subscription') {
    for (const key of API_ENV_VARS_TO_STRIP) {
      if (key in childEnv && childEnv[key] !== undefined) {
        strippedVars.push(key);
        delete childEnv[key];
      }
    }
  }
  return {
    defaultModel: defaultModel && isSafeFlagValue(defaultModel) ? defaultModel : undefined,
    defaultEffort: defaultEffort && VALID_EFFORTS.includes(defaultEffort) ? defaultEffort : undefined,
    authMode,
    childEnv,
    strippedVars,
  };
}

function fail(message, exitCode = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(exitCode);
}

function isSafeFlagValue(value) {
  return Boolean(value) && !value.startsWith('-') && !/[\0\r\n]/.test(value);
}

function parseArgs(argv) {
  const options = {
    addDirs: [],
    images: [],
  };
  const booleanFlags = new Set([
    '--check',
    '--help',
    '--worktree',
    '--ephemeral',
    '--skip-git-repo-check',
    '--uncommitted',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (booleanFlags.has(key)) {
      options[key.slice(2)] = true;
      continue;
    }
    if (!key.startsWith('--')) fail(`Unexpected argument: ${key}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) fail(`Missing value for ${key}`);
    i += 1;

    if (key === '--add-dir') {
      options.addDirs.push(value);
    } else if (key === '--image') {
      options.images.push(value);
    } else {
      options[key.slice(2)] = value;
    }
  }
  return options;
}

async function isExecutable(candidate) {
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findCodex() {
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex'];

  for (const entry of pathEntries) {
    const clean = entry.replace(/^"|"$/g, '');
    for (const name of names) {
      const candidate = path.join(clean, name);
      if (await isExecutable(candidate)) return candidate;
    }
  }

  const home = os.homedir();
  const fallbackDirs =
    process.platform === 'win32'
      ? [
          process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : '',
          process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'codex') : '',
        ]
      : [
          path.join(home, '.local', 'bin'),
          '/usr/local/bin',
          '/opt/homebrew/bin',
          path.join(home, '.npm-global', 'bin'),
        ];

  for (const dir of fallbackDirs.filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

async function isInsideGitRepo(dirPath) {
  let current = path.resolve(dirPath);
  while (true) {
    try {
      await access(path.join(current, '.git'), constants.F_OK);
      return true;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}

function run(executable, args, cwd, timeoutMs, stdinText, env = process.env) {
  return new Promise((resolve, reject) => {
    const useStdin = stdinText !== undefined;
    const child = spawn(executable, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let truncated = false;
    let timedOut = false;
    let killTimer;

    const append = (current, chunk) => {
      if (current.length >= MAX_OUTPUT_BYTES) {
        truncated = true;
        return current;
      }
      const remaining = MAX_OUTPUT_BYTES - current.length;
      if (chunk.length > remaining) truncated = true;
      return Buffer.concat([current, chunk.subarray(0, remaining)]);
    };

    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk);
    });

    if (useStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText, 'utf8');
    }

    child.on('error', (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, 5000);
      killTimer.unref();
    }, timeoutMs);

    child.on('close', (exitCode) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        exitCode,
        stdout: stdout.toString('utf8'),
        stderr: stderr.toString('utf8'),
        timedOut,
        truncated,
      });
    });
  });
}

function parseJsonl(rawStdout) {
  const messages = [];
  let threadId;
  let turnError;
  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
        threadId = event.thread_id;
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        messages.push(event.item.text);
      }
      if (event.type === 'turn.failed') {
        turnError = event.error?.message ?? event.message ?? 'Codex turn failed';
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return { threadId, finalMessage: messages.join('\n\n').trim(), turnError };
}

function printHelp() {
  process.stdout.write(
    [
      'Usage:',
      '  codex-delegate.mjs --check',
      '  codex-delegate.mjs --action delegate --cwd PATH --prompt-file PATH [--sandbox read-only|workspace-write] [--worktree] [--ephemeral] [--model NAME] [--reasoning-effort LEVEL] [--profile NAME] [--add-dir PATH]... [--image FILE]... [--output-format text|jsonl] [--timeout-seconds N]',
      '  codex-delegate.mjs --action resume --cwd PATH --session-id ID --prompt-file PATH [--sandbox read-only|workspace-write] [--worktree] [--ephemeral] [--model NAME] [--reasoning-effort LEVEL] [--image FILE]... [--output-format text|jsonl] [--timeout-seconds N]',
      '  codex-delegate.mjs --action review --cwd PATH [--uncommitted | --base BRANCH | --commit SHA | --prompt-file PATH] [--title TEXT] [--ephemeral] [--skip-git-repo-check] [--model NAME] [--reasoning-effort LEVEL] [--output-format text|jsonl] [--timeout-seconds N]',
    ].join('\n') + '\n',
  );
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  printHelp();
  process.exit(0);
}

const executable = await findCodex();
if (!executable) fail('Codex CLI was not found. Install `@openai/codex` and authenticate with `codex login` first.', 1);

const runtimeConfig = getRuntimeConfig();

if (options.check) {
  const [versionRes, authRes] = await Promise.all([
    run(executable, ['--version'], process.cwd(), 10_000, undefined, runtimeConfig.childEnv),
    run(executable, ['login', 'status'], process.cwd(), 10_000, undefined, runtimeConfig.childEnv),
  ]);
  const version = versionRes.stdout.trim() || versionRes.stderr.trim() || 'unknown';
  const authStatus = [authRes.stdout.trim(), authRes.stderr.trim()].filter(Boolean).join('\n') || 'unknown';
  const authenticated = authRes.exitCode === 0 && !authRes.timedOut;
  process.stdout.write(
    `${JSON.stringify({
      available: true,
      authenticated,
      executable,
      version,
      authStatus,
      authMode: runtimeConfig.authMode,
      defaultModel: runtimeConfig.defaultModel ?? null,
      defaultReasoningEffort: runtimeConfig.defaultEffort ?? null,
      strippedApiEnvVars: runtimeConfig.strippedVars,
      runnerVersion: VERSION,
    })}\n`,
  );
  process.exit(authenticated ? 0 : 1);
}

const action = options.action ?? 'delegate';
if (!VALID_ACTIONS.includes(action)) fail(`Unsupported --action: ${action}`);
if (!options.cwd) fail('--cwd is required');

const workspace = path.resolve(options.cwd);
try {
  const info = await stat(workspace);
  if (!info.isDirectory()) fail(`Workspace is not a directory: ${workspace}`);
} catch {
  fail(`Workspace is not accessible: ${workspace}`);
}

const outputFormat = options['output-format'] ?? 'text';
if (!VALID_FORMATS.includes(outputFormat)) fail(`Unsupported --output-format: ${outputFormat}`);

const timeoutSeconds = Number(options['timeout-seconds'] ?? 900);
if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 1800) {
  fail('--timeout-seconds must be an integer from 1 to 1800');
}

if (options.model && !isSafeFlagValue(options.model)) fail('Invalid --model value');
if (options.profile && !isSafeFlagValue(options.profile)) fail('Invalid --profile value');
if (options['reasoning-effort'] && !VALID_EFFORTS.includes(options['reasoning-effort'])) {
  fail(`Unsupported --reasoning-effort: ${options['reasoning-effort']}`);
}

async function readPromptFile(filePath) {
  const resolved = path.resolve(filePath);
  let text;
  try {
    text = await readFile(resolved, 'utf8');
  } catch {
    fail(`Prompt file is not readable: ${resolved}`);
  }
  if (!text.trim()) fail('Prompt must not be empty');
  if (text.length > MAX_PROMPT_CHARS) fail(`Prompt exceeds ${MAX_PROMPT_CHARS} characters`);
  return text;
}

const effectiveModel = options.model ?? runtimeConfig.defaultModel;
const effectiveEffort = options['reasoning-effort'] ?? runtimeConfig.defaultEffort;
const forceOpenAiProvider = runtimeConfig.authMode === 'subscription';

let codexArgs = [];
let stdinPrompt;
let effectiveSandbox = 'read-only';

if (action === 'delegate') {
  if (!options['prompt-file']) fail('--prompt-file is required for delegate');
  stdinPrompt = await readPromptFile(options['prompt-file']);
  effectiveSandbox = options.sandbox ?? 'read-only';
  if (!VALID_SANDBOXES.includes(effectiveSandbox)) fail(`Unsupported --sandbox: ${effectiveSandbox}`);
  if (options.addDirs.length > 0 && effectiveSandbox !== 'workspace-write') {
    fail('--add-dir is only permitted when --sandbox is workspace-write');
  }
  if (options.worktree && !(await isInsideGitRepo(workspace))) {
    fail(`--worktree requires a Git repository at or above: ${workspace}`);
  }

  codexArgs = ['exec', '--sandbox', effectiveSandbox, '--json', '--color', 'never', '-C', workspace];
  if (options.worktree) codexArgs.push('--worktree');
  else codexArgs.push('--skip-git-repo-check');
  if (options.ephemeral) codexArgs.push('--ephemeral');
  if (forceOpenAiProvider) codexArgs.push('-c', 'model_provider="openai"');
  if (effectiveModel) codexArgs.push('-m', effectiveModel);
  if (effectiveEffort) codexArgs.push('-c', `model_reasoning_effort="${effectiveEffort}"`);
  if (options.profile) codexArgs.push('-p', options.profile);
  for (const dir of options.addDirs) codexArgs.push('--add-dir', path.resolve(dir));
  for (const img of options.images) codexArgs.push('-i', path.resolve(img));
  codexArgs.push('-');
} else if (action === 'resume') {
  const sessionId = options['session-id'];
  if (!sessionId || !isSafeFlagValue(sessionId)) fail('Valid --session-id is required for resume');
  if (!options['prompt-file']) fail('--prompt-file is required for resume');
  stdinPrompt = await readPromptFile(options['prompt-file']);
  effectiveSandbox = options.sandbox ?? 'read-only';
  if (!VALID_SANDBOXES.includes(effectiveSandbox)) fail(`Unsupported --sandbox: ${effectiveSandbox}`);
  if (options.worktree && !(await isInsideGitRepo(workspace))) {
    fail(`--worktree requires a Git repository at or above: ${workspace}`);
  }

  codexArgs = ['exec', 'resume', '-c', `sandbox_mode="${effectiveSandbox}"`, '--json'];
  if (options.worktree) codexArgs.push('--worktree');
  else codexArgs.push('--skip-git-repo-check');
  if (options.ephemeral) codexArgs.push('--ephemeral');
  if (forceOpenAiProvider) codexArgs.push('-c', 'model_provider="openai"');
  if (effectiveModel) codexArgs.push('-m', effectiveModel);
  if (effectiveEffort) codexArgs.push('-c', `model_reasoning_effort="${effectiveEffort}"`);
  for (const img of options.images) codexArgs.push('-i', path.resolve(img));
  codexArgs.push(sessionId, '-');
} else {
  const targets = [];
  if (options.uncommitted) targets.push('uncommitted');
  if (options.base) targets.push('base');
  if (options.commit) targets.push('commit');
  if (options['prompt-file']) targets.push('prompt-file');
  if (targets.length > 1) {
    fail(`Conflicting review targets (${targets.join(', ')}): pass at most one of --uncommitted, --base, --commit, or --prompt-file`);
  }
  if (!options['skip-git-repo-check'] && !(await isInsideGitRepo(workspace))) {
    fail(`review expects a Git repository at or above: ${workspace} (or pass --skip-git-repo-check)`);
  }
  if (options.base && !isSafeFlagValue(options.base)) fail('Invalid --base value');
  if (options.commit && !isSafeFlagValue(options.commit)) fail('Invalid --commit value');
  if (options.title && !isSafeFlagValue(options.title)) fail('Invalid --title value');

  codexArgs = ['exec', 'review', '-c', 'sandbox_mode="read-only"', '--json'];
  if (options['skip-git-repo-check']) codexArgs.push('--skip-git-repo-check');
  if (options.ephemeral) codexArgs.push('--ephemeral');
  if (forceOpenAiProvider) codexArgs.push('-c', 'model_provider="openai"');
  if (effectiveModel) codexArgs.push('-m', effectiveModel);
  if (effectiveEffort) codexArgs.push('-c', `model_reasoning_effort="${effectiveEffort}"`);
  if (options.title) codexArgs.push('--title', options.title);

  if (options.base) {
    codexArgs.push('--base', options.base);
  } else if (options.commit) {
    codexArgs.push('--commit', options.commit);
  } else if (options['prompt-file']) {
    stdinPrompt = await readPromptFile(options['prompt-file']);
    codexArgs.push('-');
  } else {
    codexArgs.push('--uncommitted');
  }
}

const result = await run(executable, codexArgs, workspace, timeoutSeconds * 1000, stdinPrompt, runtimeConfig.childEnv);
const parsed = parseJsonl(result.stdout);

if (outputFormat === 'jsonl') {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr && result.exitCode !== 0) process.stderr.write(result.stderr);
} else {
  const text = parsed.finalMessage || result.stdout.trim();
  if (text) process.stdout.write(`${text}\n`);
  if (parsed.turnError) process.stderr.write(`Codex turn error: ${parsed.turnError}\n`);
  if (result.exitCode !== 0 && result.stderr) process.stderr.write(result.stderr);
  const footer = [`action=${action}`, `sandbox=${effectiveSandbox}`, `exit_code=${result.exitCode ?? 'null'}`];
  if (parsed.threadId) footer.push(`thread_id=${parsed.threadId}`);
  process.stdout.write(`\n[codex] ${footer.join(' ')}\n`);
}

if (result.truncated) process.stderr.write('\nOutput was truncated at 2 MiB.\n');
if (result.timedOut) fail(`Codex timed out after ${timeoutSeconds} seconds`, 124);
process.exit(parsed.turnError ? 1 : (result.exitCode ?? 1));
