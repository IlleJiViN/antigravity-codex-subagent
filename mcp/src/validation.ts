import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import * as z from 'zod/v4';

export const VERSION = '0.1.0';
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const MAX_PROMPT_CHARS = 100_000;
export const SANDBOX_MODES = ['read-only', 'workspace-write'] as const;
export const OUTPUT_FORMATS = ['text', 'jsonl'] as const;
export const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra'] as const;

export type SandboxMode = (typeof SANDBOX_MODES)[number];
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * Reject flag injection (`-...`) and control characters in CLI flag values.
 */
export function isSafeFlagValue(value: string): boolean {
  if (!value || value.startsWith('-')) return false;
  return !/[\0\r\n]/.test(value);
}

export function safeFlagString(label: string, maxLength = 200) {
  return z
    .string()
    .trim()
    .min(1)
    .max(maxLength)
    .refine(isSafeFlagValue, {
      message: `${label} must not start with '-' or contain newline/null characters`,
    });
}

export const codexCheckInputSchema = z.object({});

export const codexDelegateInputSchema = z.object({
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS).describe('Complete bounded task prompt for Codex'),
  cwd: z.string().min(1).describe('Absolute or existing workspace directory'),
  sandbox: z.enum(SANDBOX_MODES).default('read-only').describe('Guarded sandbox policy (defaults to read-only)'),
  worktree: z.boolean().default(false).describe('Run Codex in a new managed Git worktree (requires a Git repository)'),
  ephemeral: z.boolean().default(false).describe('Do not persist Codex session files to disk'),
  outputFormat: z.enum(OUTPUT_FORMATS).default('text').describe('Return parsed assistant text or raw JSONL events'),
  timeoutSeconds: z.number().int().min(1).max(1800).default(900),
  model: safeFlagString('model').optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  profile: safeFlagString('profile').optional(),
  addDirs: z.array(z.string().min(1)).max(16).optional().describe('Additional writable directories (only allowed with workspace-write)'),
  images: z.array(z.string().min(1)).max(8).optional().describe('Optional image file paths to attach'),
  skipGitRepoCheck: z.boolean().default(true).describe('Allow running outside a Git repository (ignored when worktree is true)'),
});

export const codexResumeInputSchema = z.object({
  sessionId: safeFlagString('sessionId', 200).describe('Codex thread/session UUID or thread name to resume'),
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS).describe('Follow-up prompt for the resumed Codex session'),
  cwd: z.string().min(1).describe('Existing working directory for the resumed session'),
  sandbox: z.enum(SANDBOX_MODES).default('read-only').describe('Explicit sandbox override clamped to read-only or workspace-write'),
  worktree: z.boolean().default(false).describe('Run resumed turn in a new managed Git worktree (requires a Git repository)'),
  ephemeral: z.boolean().default(false).describe('Do not persist updated session files to disk'),
  outputFormat: z.enum(OUTPUT_FORMATS).default('text').describe('Return parsed assistant text or raw JSONL events'),
  timeoutSeconds: z.number().int().min(1).max(1800).default(900),
  model: safeFlagString('model').optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  images: z.array(z.string().min(1)).max(8).optional().describe('Optional image file paths to attach'),
  skipGitRepoCheck: z.boolean().default(true).describe('Allow running outside a Git repository (ignored when worktree is true)'),
});

export const codexReviewInputSchema = z.object({
  cwd: z.string().min(1).describe('Existing Git repository directory to review'),
  uncommitted: z.boolean().optional().describe('Review staged, unstaged, and untracked changes'),
  base: safeFlagString('base', 200).optional().describe('Review changes against the given base branch'),
  commit: safeFlagString('commit', 200).optional().describe('Review the changes introduced by a commit SHA'),
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS).optional().describe('Custom review prompt (mutually exclusive with uncommitted/base/commit)'),
  title: safeFlagString('title', 200).optional().describe('Optional commit title to display in the review summary'),
  ephemeral: z.boolean().default(false).describe('Do not persist review session files to disk'),
  outputFormat: z.enum(OUTPUT_FORMATS).default('text').describe('Return parsed review text or raw JSONL events'),
  timeoutSeconds: z.number().int().min(1).max(1800).default(900),
  model: safeFlagString('model').optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  skipGitRepoCheck: z.boolean().default(false).describe('Allow running outside a Git repository'),
});

export type CodexDelegateInput = z.infer<typeof codexDelegateInputSchema>;
export type CodexResumeInput = z.infer<typeof codexResumeInputSchema>;
export type CodexReviewInput = z.infer<typeof codexReviewInputSchema>;

export async function assertExistingDirectory(targetPath: string, label = 'Directory'): Promise<string> {
  const resolved = path.resolve(targetPath);
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw new Error(`${label} is not accessible: ${resolved}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`${label} is not a directory: ${resolved}`);
  }
  await access(resolved, constants.R_OK);
  return resolved;
}

export async function assertReadableFile(targetPath: string, label = 'File'): Promise<string> {
  const resolved = path.resolve(targetPath);
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw new Error(`${label} is not accessible: ${resolved}`);
  }
  if (!info.isFile()) {
    throw new Error(`${label} is not a regular file: ${resolved}`);
  }
  await access(resolved, constants.R_OK);
  return resolved;
}

export async function isInsideGitRepo(dirPath: string): Promise<boolean> {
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
