import { access, chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as z from 'zod/v4';

export const VERSION = '0.2.0';
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const MAX_DIFF_BYTES = 256 * 1024;
export const MAX_DELTA_STAT_BYTES = 8 * 1024;
export const MAX_SCHEMA_BYTES = 64 * 1024;
export const MAX_ACTIVE_WORKTREES = 4;
export const MAX_PROMPT_CHARS = 100_000;
export const SANDBOX_MODES = ['read-only', 'workspace-write'] as const;
export const OUTPUT_FORMATS = ['text', 'jsonl'] as const;
export const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra'] as const;
export const AUTH_MODES = ['inherit', 'subscription', 'api-key'] as const;

export type SandboxMode = (typeof SANDBOX_MODES)[number];
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export type AuthMode = (typeof AUTH_MODES)[number];

export type PathBoundaryViolation = {
  path: string;
  reason: 'forbidden' | 'outside_allowed';
  matchedPattern?: string;
};

export const DEFAULT_JUDGMENT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary', 'rationale', 'verification', 'risks', 'confidence'],
  properties: {
    status: {
      type: 'string',
      enum: ['ready_for_review', 'needs_decision', 'blocked'],
    },
    summary: { type: 'string' },
    rationale: { type: 'string' },
    verification: {
      type: 'array',
      items: { type: 'string' },
    },
    risks: {
      type: 'array',
      items: { type: 'string' },
    },
    confidence: {
      type: 'string',
      enum: ['low', 'medium', 'high'],
    },
  },
};

export type StructuredJudgment = {
  status: 'ready_for_review' | 'needs_decision' | 'blocked';
  summary: string;
  rationale: string;
  verification: string[];
  risks: string[];
  confidence: 'low' | 'medium' | 'high';
};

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

export const pathPatternListSchema = z
  .array(z.string().trim().min(1).max(300))
  .max(64)
  .optional();

export function normalizeRelativePath(targetPath: string): string {
  let normalized = targetPath.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function globToRegExp(pattern: string): RegExp {
  let regexBody = '';
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith('**/', i)) {
      regexBody += '(?:.*/)?';
      i += 3;
      continue;
    }
    if (pattern.startsWith('**', i)) {
      regexBody += '.*';
      i += 2;
      continue;
    }
    const ch = pattern[i];
    if (ch === '*') {
      regexBody += '[^/]*';
    } else if (ch === '?') {
      regexBody += '[^/]';
    } else {
      regexBody += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    i += 1;
  }
  return new RegExp(`^${regexBody}$`);
}

export function matchesPathPattern(filePath: string, rawPattern: string): boolean {
  const normFile = normalizeRelativePath(filePath);
  let pattern = rawPattern.trim().replace(/\\/g, '/');
  while (pattern.startsWith('./')) {
    pattern = pattern.slice(2);
  }
  pattern = pattern.replace(/\/+/g, '/');
  if (!pattern || !normFile) return false;
  if (pattern === '.' || pattern === '**') return true;

  const hasWildcard = /[*?]/.test(pattern);
  if (hasWildcard) {
    const cleanPattern = pattern.endsWith('/') ? `${pattern}**` : pattern;
    return globToRegExp(cleanPattern).test(normFile);
  }

  if (pattern.endsWith('/')) {
    const dirPrefix = pattern.slice(0, -1);
    return normFile === dirPrefix || normFile.startsWith(`${dirPrefix}/`);
  }

  return normFile === pattern || normFile.startsWith(`${pattern}/`);
}

export function evaluatePathBoundaries(
  changedFiles: string[],
  allowedPaths?: string[],
  forbiddenPaths?: string[],
): PathBoundaryViolation[] {
  const violations: PathBoundaryViolation[] = [];
  const hasAllowed = Boolean(allowedPaths && allowedPaths.length > 0);

  for (const filePath of changedFiles) {
    const forbiddenMatch = forbiddenPaths?.find((pattern) => matchesPathPattern(filePath, pattern));
    if (forbiddenMatch) {
      violations.push({
        path: filePath,
        reason: 'forbidden',
        matchedPattern: forbiddenMatch,
      });
      continue;
    }

    if (hasAllowed) {
      const allowedMatch = allowedPaths?.some((pattern) => matchesPathPattern(filePath, pattern));
      if (!allowedMatch) {
        violations.push({
          path: filePath,
          reason: 'outside_allowed',
        });
      }
    }
  }

  return violations;
}

export const codexCheckInputSchema = z.object({});

export const codexDelegateInputSchema = z.object({
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS).describe('Complete bounded task prompt for Codex'),
  cwd: z.string().min(1).describe('Absolute or existing workspace directory'),
  sandbox: z.enum(SANDBOX_MODES).default('read-only').describe('Guarded sandbox policy (defaults to read-only)'),
  worktree: z.boolean().default(false).describe('Run Codex in a new managed Git worktree (requires a Git repository)'),
  ephemeral: z.boolean().default(false).describe('Do not persist Codex session files to disk'),
  outputFormat: z.enum(OUTPUT_FORMATS).default('text').describe('Return parsed assistant text or raw JSONL events'),
  outputSchema: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional JSON Schema object describing the expected final response shape'),
  timeoutSeconds: z.number().int().min(1).max(1800).default(900),
  model: safeFlagString('model').optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  profile: safeFlagString('profile').optional(),
  addDirs: z.array(z.string().min(1)).max(16).optional().describe('Additional writable directories (only allowed with workspace-write)'),
  images: z.array(z.string().min(1)).max(8).optional().describe('Optional image file paths to attach'),
  allowedPaths: pathPatternListSchema.describe('Optional relative path/dir/glob allowlist audited against modified files'),
  forbiddenPaths: pathPatternListSchema.describe('Optional relative path/dir/glob denylist audited against modified files'),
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
  outputSchema: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional JSON Schema object describing the expected final response shape'),
  timeoutSeconds: z.number().int().min(1).max(1800).default(900),
  model: safeFlagString('model').optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  images: z.array(z.string().min(1)).max(8).optional().describe('Optional image file paths to attach'),
  allowedPaths: pathPatternListSchema.describe('Optional relative path/dir/glob allowlist audited against net-delta files'),
  forbiddenPaths: pathPatternListSchema.describe('Optional relative path/dir/glob denylist audited against net-delta files'),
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

export const codexForkEvalInputSchema = z.object({
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS).describe('Bounded task or trial evaluation prompt for Codex inside the disposable fork worktree'),
  cwd: z.string().min(1).describe('Existing Git repository directory to fork from'),
  sessionId: safeFlagString('sessionId', 200).optional().describe('Optional Codex thread/session ID to fork via `codex exec fork`'),
  sandbox: z.enum(SANDBOX_MODES).default('workspace-write').describe('Sandbox inside the disposable worktree (defaults to workspace-write; clamped to read-only or workspace-write)'),
  includeUncommitted: z.boolean().default(false).describe('Apply current tracked uncommitted diff into the disposable worktree before Codex runs'),
  cleanup: z.boolean().default(true).describe('Automatically delete the disposable worktree after capturing the evaluation diff (set false only to inspect/test manually before calling codex_cleanup_worktree)'),
  structuredJudgment: z.boolean().default(true).describe('Attach the default structured evaluation schema when outputSchema is omitted'),
  outputSchema: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional custom JSON Schema object overriding the default structured judgment schema'),
  ephemeral: z.boolean().default(true).describe('Do not persist forked Codex session files to disk (defaults to true)'),
  outputFormat: z.enum(OUTPUT_FORMATS).default('text').describe('Return formatted evaluation packet or raw JSONL events'),
  timeoutSeconds: z.number().int().min(1).max(1800).default(900),
  model: safeFlagString('model').optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  profile: safeFlagString('profile').optional(),
  images: z.array(z.string().min(1)).max(8).optional().describe('Optional image file paths to attach'),
  allowedPaths: pathPatternListSchema.describe('Optional relative path/dir/glob allowlist audited against worktree changes'),
  forbiddenPaths: pathPatternListSchema.describe('Optional relative path/dir/glob denylist audited against worktree changes'),
});

export const codexCleanupWorktreeInputSchema = z.object({
  worktreeId: safeFlagString('worktreeId', 128).optional().describe('Managed worktree ID returned by codex_fork_eval'),
  all: z.boolean().default(false).describe('Remove all active managed fork worktrees created by this server'),
});

export type CodexDelegateInput = z.infer<typeof codexDelegateInputSchema>;
export type CodexResumeInput = z.infer<typeof codexResumeInputSchema>;
export type CodexReviewInput = z.infer<typeof codexReviewInputSchema>;
export type CodexForkEvalInput = z.infer<typeof codexForkEvalInputSchema>;
export type CodexCleanupWorktreeInput = z.infer<typeof codexCleanupWorktreeInputSchema>;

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

export async function writeTempOutputSchema(
  schema: Record<string, unknown>,
): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  const serialized = JSON.stringify(schema, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SCHEMA_BYTES) {
    throw new Error(`outputSchema exceeds ${MAX_SCHEMA_BYTES} bytes`);
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-schema-'));
  try {
    await chmod(dir, 0o700).catch(() => {});
    const filePath = path.join(dir, 'schema.json');
    await writeFile(filePath, serialized, { encoding: 'utf8', mode: 0o600 });
    return {
      filePath,
      cleanup: async () => {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
