import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AUTH_MODES,
  MAX_OUTPUT_BYTES,
  REASONING_EFFORTS,
  isSafeFlagValue,
  type AuthMode,
  type CodexDelegateInput,
  type CodexResumeInput,
  type CodexReviewInput,
  type OutputFormat,
  type ReasoningEffort,
  type SandboxMode,
} from './validation.js';

export const API_ENV_VARS_TO_STRIP = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'] as const;

export type RuntimeConfig = {
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffort;
  authMode: AuthMode;
};

export type RunResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
};

export type CodexUsage = {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
};

export type ParsedCodexJsonl = {
  threadId?: string;
  finalMessage: string;
  agentMessages: string[];
  warnings: string[];
  turnError?: string;
  usage?: CodexUsage;
  worktreePath?: string;
  parsedEventCount: number;
};

export type ToolRunMeta = {
  action: 'delegate' | 'resume' | 'review' | 'fork_eval';
  sandbox: SandboxMode;
  cwd: string;
  worktree: boolean;
  timeoutSeconds: number;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  authMode?: AuthMode;
  readOnlyCheck?: 'clean' | 'violation';
  boundaryCheck?: 'ok' | 'violation';
};

let activeRuns = 0;

export function getMaxConcurrentRuns(): number {
  const raw = Number(process.env.CODEX_SUBAGENT_MAX_CONCURRENCY ?? 3);
  if (!Number.isInteger(raw)) return 3;
  return Math.max(1, Math.min(6, raw));
}

export function getActiveRunCount(): number {
  return activeRuns;
}

export function acquireRunSlot(limit = getMaxConcurrentRuns()): () => void {
  if (activeRuns >= limit) {
    throw new Error(
      `Concurrent Codex worker limit reached (${activeRuns}/${limit}). Wait for active delegations to finish before starting another.`,
    );
  }
  activeRuns += 1;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      activeRuns = Math.max(0, activeRuns - 1);
    }
  };
}

export function resolveRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const rawModel = env.CODEX_DEFAULT_MODEL?.trim();
  const defaultModel = rawModel && isSafeFlagValue(rawModel) ? rawModel : undefined;

  const rawEffort = env.CODEX_DEFAULT_REASONING_EFFORT?.trim() as ReasoningEffort | undefined;
  const defaultReasoningEffort =
    rawEffort && (REASONING_EFFORTS as readonly string[]).includes(rawEffort) ? rawEffort : undefined;

  const rawAuthMode = env.CODEX_AUTH_MODE?.trim() as AuthMode | undefined;
  const authMode: AuthMode =
    rawAuthMode && (AUTH_MODES as readonly string[]).includes(rawAuthMode) ? rawAuthMode : 'inherit';

  return {
    defaultModel,
    defaultReasoningEffort,
    authMode,
  };
}

export function buildCodexChildEnv(
  authMode: AuthMode,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { env: NodeJS.ProcessEnv; strippedVars: string[] } {
  const env: NodeJS.ProcessEnv = { ...baseEnv, CODEX_SUBAGENT_ACTIVE: '1' };
  const strippedVars: string[] = [];

  if (authMode === 'subscription') {
    for (const key of API_ENV_VARS_TO_STRIP) {
      if (key in env && env[key] !== undefined) {
        strippedVars.push(key);
        delete env[key];
      }
    }
  }

  return { env, strippedVars };
}

export function assertNotRecursiveInvocation(env: NodeJS.ProcessEnv = process.env): void {
  if (env.CODEX_SUBAGENT_ACTIVE === '1') {
    throw new Error('Recursive codex-subagent invocation blocked (CODEX_SUBAGENT_ACTIVE=1).');
  }
}

async function isExecutable(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findCodex(): Promise<string | undefined> {
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex'];

  for (const directory of pathEntries) {
    const cleanDir = directory.replace(/^"|"$/g, '');
    for (const name of names) {
      const candidate = path.join(cleanDir, name);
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

  for (const directory of fallbackDirs.filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (await isExecutable(candidate)) return candidate;
    }
  }

  return undefined;
}

export function buildDelegateArgs(opts: {
  cwd: string;
  sandbox: SandboxMode;
  worktree: boolean;
  ephemeral: boolean;
  skipGitRepoCheck: boolean;
  outputSchemaPath?: string;
  model?: string;
  reasoningEffort?: CodexDelegateInput['reasoningEffort'];
  profile?: string;
  forceOpenAiProvider?: boolean;
  addDirs?: string[];
  images?: string[];
}): string[] {
  if (opts.addDirs?.length && opts.sandbox !== 'workspace-write') {
    throw new Error('addDirs is only permitted when sandbox is "workspace-write"');
  }
  if (opts.model && !isSafeFlagValue(opts.model)) {
    throw new Error('Invalid model value');
  }
  if (opts.profile && !isSafeFlagValue(opts.profile)) {
    throw new Error('Invalid profile value');
  }

  const args = ['exec', '--sandbox', opts.sandbox, '--json', '--color', 'never', '-C', opts.cwd];

  if (opts.worktree) {
    args.push('--worktree');
  } else if (opts.skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }

  if (opts.ephemeral) args.push('--ephemeral');
  if (opts.outputSchemaPath) args.push('--output-schema', opts.outputSchemaPath);
  if (opts.forceOpenAiProvider) args.push('-c', 'model_provider="openai"');
  if (opts.model) args.push('-m', opts.model);
  if (opts.reasoningEffort) args.push('-c', `model_reasoning_effort="${opts.reasoningEffort}"`);
  if (opts.profile) args.push('-p', opts.profile);

  for (const dir of opts.addDirs ?? []) {
    args.push('--add-dir', dir);
  }
  for (const img of opts.images ?? []) {
    args.push('-i', img);
  }

  args.push('-');
  return args;
}

export function buildResumeArgs(opts: {
  sessionId: string;
  sandbox: SandboxMode;
  worktree: boolean;
  ephemeral: boolean;
  skipGitRepoCheck: boolean;
  outputSchemaPath?: string;
  model?: string;
  reasoningEffort?: CodexResumeInput['reasoningEffort'];
  forceOpenAiProvider?: boolean;
  images?: string[];
}): string[] {
  if (!isSafeFlagValue(opts.sessionId)) {
    throw new Error('Invalid sessionId value');
  }
  if (opts.model && !isSafeFlagValue(opts.model)) {
    throw new Error('Invalid model value');
  }

  // `codex exec resume` does not support `--sandbox`, `-C`, `--color`, `-p`, or `--add-dir`.
  // Clamp sandbox explicitly via `-c sandbox_mode="..."`.
  const args = ['exec', 'resume', '-c', `sandbox_mode="${opts.sandbox}"`, '--json'];

  if (opts.worktree) {
    args.push('--worktree');
  } else if (opts.skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }

  if (opts.ephemeral) args.push('--ephemeral');
  if (opts.outputSchemaPath) args.push('--output-schema', opts.outputSchemaPath);
  if (opts.forceOpenAiProvider) args.push('-c', 'model_provider="openai"');
  if (opts.model) args.push('-m', opts.model);
  if (opts.reasoningEffort) args.push('-c', `model_reasoning_effort="${opts.reasoningEffort}"`);

  for (const img of opts.images ?? []) {
    args.push('-i', img);
  }

  args.push(opts.sessionId, '-');
  return args;
}

export function buildForkArgs(opts: {
  sessionId: string;
  sandbox: SandboxMode;
  ephemeral: boolean;
  skipGitRepoCheck: boolean;
  outputSchemaPath?: string;
  model?: string;
  reasoningEffort?: CodexDelegateInput['reasoningEffort'];
  forceOpenAiProvider?: boolean;
  images?: string[];
}): string[] {
  if (!isSafeFlagValue(opts.sessionId)) {
    throw new Error('Invalid sessionId value');
  }
  if (opts.model && !isSafeFlagValue(opts.model)) {
    throw new Error('Invalid model value');
  }

  // `codex exec fork` does not support `--sandbox`, `-C`, `--color`, `-p`, or `--add-dir`.
  // Run inside the target worktree cwd and clamp sandbox via `-c sandbox_mode="..."`.
  const args = ['exec', 'fork', '-c', `sandbox_mode="${opts.sandbox}"`, '--json'];

  if (opts.skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (opts.ephemeral) args.push('--ephemeral');
  if (opts.outputSchemaPath) args.push('--output-schema', opts.outputSchemaPath);
  if (opts.forceOpenAiProvider) args.push('-c', 'model_provider="openai"');
  if (opts.model) args.push('-m', opts.model);
  if (opts.reasoningEffort) args.push('-c', `model_reasoning_effort="${opts.reasoningEffort}"`);

  for (const img of opts.images ?? []) {
    args.push('-i', img);
  }

  args.push(opts.sessionId, '-');
  return args;
}

export function buildReviewArgs(opts: {
  uncommitted?: boolean;
  base?: string;
  commit?: string;
  prompt?: string;
  title?: string;
  ephemeral: boolean;
  skipGitRepoCheck: boolean;
  model?: string;
  reasoningEffort?: CodexReviewInput['reasoningEffort'];
  forceOpenAiProvider?: boolean;
}): { args: string[]; stdinPrompt?: string } {
  if (opts.base && !isSafeFlagValue(opts.base)) throw new Error('Invalid base value');
  if (opts.commit && !isSafeFlagValue(opts.commit)) throw new Error('Invalid commit value');
  if (opts.title && !isSafeFlagValue(opts.title)) throw new Error('Invalid title value');
  if (opts.model && !isSafeFlagValue(opts.model)) throw new Error('Invalid model value');

  const selectedTargets: string[] = [];
  if (opts.uncommitted) selectedTargets.push('uncommitted');
  if (opts.base) selectedTargets.push('base');
  if (opts.commit) selectedTargets.push('commit');
  if (opts.prompt) selectedTargets.push('prompt');

  if (selectedTargets.length > 1) {
    throw new Error(
      `Conflicting codex_review targets (${selectedTargets.join(', ')}): Codex CLI requires uncommitted, base, commit, and prompt to be mutually exclusive. Use codex_delegate in read-only mode to combine custom instructions with a diff target.`,
    );
  }

  // Always lock review to read-only.
  const args = ['exec', 'review', '-c', 'sandbox_mode="read-only"', '--json'];

  if (opts.skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (opts.ephemeral) args.push('--ephemeral');
  if (opts.forceOpenAiProvider) args.push('-c', 'model_provider="openai"');
  if (opts.model) args.push('-m', opts.model);
  if (opts.reasoningEffort) args.push('-c', `model_reasoning_effort="${opts.reasoningEffort}"`);
  if (opts.title) args.push('--title', opts.title);

  if (opts.base) {
    args.push('--base', opts.base);
    return { args };
  }
  if (opts.commit) {
    args.push('--commit', opts.commit);
    return { args };
  }
  if (opts.prompt) {
    args.push('-');
    return { args, stdinPrompt: opts.prompt };
  }

  args.push('--uncommitted');
  return { args };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return isObject(parsed) && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function describeProgressEvent(rawLine: string): string | undefined {
  const line = rawLine.trim();
  if (!line.startsWith('{')) return undefined;
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObject(event) || typeof event.type !== 'string') return undefined;

  if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
    return `Codex thread started (${event.thread_id.slice(0, 8)})`;
  }
  if (event.type === 'turn.started') {
    return 'Codex turn started';
  }
  if (event.type === 'item.completed' && isObject(event.item) && typeof event.item.type === 'string') {
    const itemType = event.item.type;
    if (itemType === 'command_execution') {
      const cmd = typeof event.item.command === 'string' ? event.item.command.trim().slice(0, 60) : 'command';
      return `Ran: ${cmd}`;
    }
    if (itemType === 'file_change') {
      return 'Updated workspace file(s)';
    }
    if (itemType === 'mcp_tool_call') {
      return 'Called MCP tool';
    }
    if (itemType === 'agent_message') {
      return 'Received Codex message';
    }
  }
  if (event.type === 'turn.completed') {
    return 'Codex turn completed';
  }
  return undefined;
}

export function parseCodexJsonl(rawStdout: string): ParsedCodexJsonl {
  const agentMessages: string[] = [];
  const warnings: string[] = [];
  let threadId: string | undefined;
  let turnError: string | undefined;
  let usage: CodexUsage | undefined;
  let worktreePath: string | undefined;
  let parsedEventCount = 0;

  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;

    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(event)) continue;
    parsedEventCount += 1;

    if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
      threadId = event.thread_id;
    }

    if (typeof event.worktree_path === 'string') {
      worktreePath = event.worktree_path;
    } else if (typeof event.cwd === 'string' && !worktreePath && event.type === 'thread.started') {
      worktreePath = event.cwd;
    }

    if (event.type === 'error' && typeof event.message === 'string') {
      warnings.push(event.message);
    }

    if (event.type === 'item.completed' && isObject(event.item)) {
      const item = event.item;
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        agentMessages.push(item.text);
      } else if (item.type === 'error' && typeof item.message === 'string') {
        warnings.push(item.message);
      }
    }

    if (event.type === 'turn.completed' && isObject(event.usage)) {
      const u = event.usage;
      usage = {
        input_tokens: typeof u.input_tokens === 'number' ? u.input_tokens : undefined,
        cached_input_tokens: typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : undefined,
        cache_write_input_tokens: typeof u.cache_write_input_tokens === 'number' ? u.cache_write_input_tokens : undefined,
        output_tokens: typeof u.output_tokens === 'number' ? u.output_tokens : undefined,
        reasoning_output_tokens: typeof u.reasoning_output_tokens === 'number' ? u.reasoning_output_tokens : undefined,
      };
    }

    if (event.type === 'turn.failed') {
      if (isObject(event.error) && typeof event.error.message === 'string') {
        turnError = event.error.message;
      } else if (typeof event.message === 'string') {
        turnError = event.message;
      }
    }
  }

  return {
    threadId,
    finalMessage: agentMessages.join('\n\n').trim(),
    agentMessages,
    warnings,
    turnError,
    usage,
    worktreePath,
    parsedEventCount,
  };
}

function killChildTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct child signal if process group is already gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore already-exited child.
  }
}

export function runProcess(
  executable: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    stdinText?: string;
    maxOutputBytes?: number;
    env?: NodeJS.ProcessEnv;
    onStdoutLine?: (line: string) => void;
  },
): Promise<RunResult> {
  const cap = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;

  return new Promise((resolve, reject) => {
    const useStdin = options.stdinText !== undefined;
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let truncated = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let lineRemainder = '';

    const append = (current: Buffer<ArrayBufferLike>, chunk: Buffer<ArrayBufferLike>): Buffer<ArrayBufferLike> => {
      if (current.length >= cap) {
        truncated = true;
        return current;
      }
      const remaining = cap - current.length;
      if (chunk.length > remaining) truncated = true;
      return Buffer.concat([current, chunk.subarray(0, remaining)]);
    };

    const emitLines = (chunk: Buffer<ArrayBufferLike>) => {
      if (!options.onStdoutLine) return;
      const text = lineRemainder + chunk.toString('utf8');
      const lines = text.split(/\r?\n/);
      lineRemainder = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) options.onStdoutLine(line);
      }
    };

    child.stdout?.on('data', (chunk: Buffer<ArrayBufferLike>) => {
      stdout = append(stdout, chunk);
      emitLines(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer<ArrayBufferLike>) => {
      stderr = append(stderr, chunk);
    });

    if (useStdin && child.stdin) {
      child.stdin.on('error', () => {
        // Child may exit before consuming all stdin; close event will report actual status.
      });
      child.stdin.end(options.stdinText, 'utf8');
    }

    child.on('error', (err) => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killChildTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          killChildTree(child, 'SIGKILL');
        }
      }, 5000);
      killTimer.unref();
    }, options.timeoutMs);

    child.on('close', (exitCode) => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (options.onStdoutLine && lineRemainder.trim()) {
        options.onStdoutLine(lineRemainder);
        lineRemainder = '';
      }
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

export function formatToolOutput(
  result: RunResult,
  parsed: ParsedCodexJsonl,
  meta: ToolRunMeta,
  outputFormat: OutputFormat,
): { text: string; isError: boolean } {
  const isError = result.timedOut || result.exitCode !== 0 || Boolean(parsed.turnError);

  if (outputFormat === 'jsonl') {
    const parts = [result.stdout.trim()];
    if (isError && result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trim()}`);
    if (result.truncated) parts.push('[Output truncated at 2 MiB]');
    if (result.timedOut) parts.push(`[Timed out after ${meta.timeoutSeconds} seconds]`);
    return {
      text: parts.filter(Boolean).join('\n\n') || '(Codex returned no output)',
      isError,
    };
  }

  const sections: string[] = [];
  if (parsed.finalMessage) {
    sections.push(parsed.finalMessage);
  } else if (result.stdout.trim()) {
    sections.push(result.stdout.trim());
  }

  if (parsed.turnError) {
    sections.push(`Codex turn error:\n${parsed.turnError}`);
  }

  if (isError && result.stderr.trim()) {
    sections.push(`stderr:\n${result.stderr.trim()}`);
  } else if (isError && parsed.warnings.length > 0) {
    sections.push(`warnings:\n${parsed.warnings.join('\n')}`);
  }

  if (result.truncated) sections.push('[Output truncated at 2 MiB]');
  if (result.timedOut) sections.push(`[Timed out after ${meta.timeoutSeconds} seconds]`);

  const footerParts = [
    `action=${meta.action}`,
    `sandbox=${meta.sandbox}`,
    `exit_code=${result.exitCode ?? 'null'}`,
  ];
  if (meta.model) footerParts.push(`model=${meta.model}`);
  if (meta.reasoningEffort) footerParts.push(`effort=${meta.reasoningEffort}`);
  if (meta.authMode && meta.authMode !== 'inherit') footerParts.push(`auth=${meta.authMode}`);
  if (parsed.threadId) footerParts.push(`thread_id=${parsed.threadId}`);
  if (meta.worktree) footerParts.push(`worktree=true`);
  if (parsed.worktreePath) footerParts.push(`worktree_path=${parsed.worktreePath}`);
  if (meta.readOnlyCheck) footerParts.push(`read_only=${meta.readOnlyCheck}`);
  if (meta.boundaryCheck) footerParts.push(`boundary=${meta.boundaryCheck}`);

  const body = sections.filter(Boolean).join('\n\n') || '(Codex returned no output)';
  return {
    text: `${body}\n\n[codex] ${footerParts.join(' ')}`,
    isError,
  };
}
