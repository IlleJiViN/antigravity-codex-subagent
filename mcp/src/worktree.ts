import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runProcess } from './codex.js';
import { MAX_ACTIVE_WORKTREES, MAX_DELTA_STAT_BYTES, MAX_DIFF_BYTES, normalizeRelativePath } from './validation.js';

export type ManagedWorktree = {
  worktreeId: string;
  repoRoot: string;
  worktreePath: string;
  baselineSha: string;
  appliedUncommitted: boolean;
  createdAt: string;
};

export type CapturedWorktreeDiff = {
  changedFiles: string[];
  untrackedFiles: string[];
  diffStat: string;
  diff: string;
  diffTruncated: boolean;
};

export type GitStatusSnapshot = {
  repoRoot: string;
  porcelain: string;
};

export type WorkspaceTreeSnapshot = {
  repoRoot: string;
  treeSha: string;
};

export type WorkspaceTreeDelta = {
  changedFiles: string[];
  diffStat: string;
};

const WORKTREE_BASE_DIR = path.join(os.tmpdir(), 'antigravity-codex-worktrees');
const MAX_UNTRACKED_SNAPSHOT_BYTES = 1_048_576;
const activeWorktrees = new Map<string, ManagedWorktree>();

export function listActiveWorktrees(): ManagedWorktree[] {
  return Array.from(activeWorktrees.values());
}

export function getActiveWorktree(worktreeId: string): ManagedWorktree | undefined {
  return activeWorktrees.get(worktreeId);
}

async function runGit(
  args: string[],
  cwd: string,
  stdinText?: string,
  maxOutputBytes = MAX_DIFF_BYTES * 2,
  env?: NodeJS.ProcessEnv,
) {
  return runProcess('git', args, {
    cwd,
    timeoutMs: 30_000,
    stdinText,
    maxOutputBytes,
    env,
  });
}

export async function resolveRepoRoot(cwd: string): Promise<string | undefined> {
  const top = await runGit(['rev-parse', '--show-toplevel'], cwd, undefined, 64 * 1024);
  if (top.exitCode !== 0 || !top.stdout.trim()) {
    return undefined;
  }
  return top.stdout.trim();
}

export async function resolveGitContext(cwd: string): Promise<{ repoRoot: string; headSha: string }> {
  const repoRoot = await resolveRepoRoot(cwd);
  if (!repoRoot) {
    throw new Error(`Directory is not inside a Git repository: ${cwd}`);
  }
  const head = await runGit(['rev-parse', 'HEAD'], repoRoot, undefined, 64 * 1024);
  if (head.exitCode !== 0 || !head.stdout.trim()) {
    throw new Error(`Git repository has no HEAD commit yet: ${repoRoot}. Create an initial commit before using codex_fork_eval.`);
  }
  return { repoRoot, headSha: head.stdout.trim() };
}

export async function captureGitStatusSnapshot(cwd: string): Promise<GitStatusSnapshot | undefined> {
  const repoRoot = await resolveRepoRoot(cwd);
  if (!repoRoot) return undefined;
  const statusRes = await runGit(['status', '--porcelain=v1', '--untracked-files=all', '-z'], repoRoot);
  if (statusRes.exitCode !== 0) return undefined;
  return {
    repoRoot,
    porcelain: statusRes.stdout,
  };
}

export async function captureWorkspaceTreeSnapshot(cwd: string): Promise<WorkspaceTreeSnapshot | undefined> {
  const repoRoot = await resolveRepoRoot(cwd);
  if (!repoRoot) return undefined;

  const tempIndexPath = path.join(os.tmpdir(), `codex-delta-idx-${randomUUID()}`);
  try {
    const indexPathRes = await runGit(['rev-parse', '--git-path', 'index'], repoRoot, undefined, 16 * 1024);
    if (indexPathRes.exitCode === 0 && indexPathRes.stdout.trim()) {
      const realIndexPath = path.resolve(repoRoot, indexPathRes.stdout.trim());
      if (existsSync(realIndexPath)) {
        await copyFile(realIndexPath, tempIndexPath);
      }
    }

    const indexEnv: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tempIndexPath };

    const addTrackedRes = await runGit(['add', '-u'], repoRoot, undefined, 64 * 1024, indexEnv);
    if (addTrackedRes.exitCode !== 0) return undefined;

    const untrackedRes = await runGit(
      ['ls-files', '--others', '--exclude-standard', '-z'],
      repoRoot,
      undefined,
      MAX_DIFF_BYTES,
    );
    if (untrackedRes.exitCode === 0 && untrackedRes.stdout) {
      const candidates = untrackedRes.stdout.split('\0').filter(Boolean);
      const eligibleFiles: string[] = [];
      for (const relPath of candidates) {
        try {
          const info = await lstat(path.join(repoRoot, relPath));
          if (info.isFile() && info.size <= MAX_UNTRACKED_SNAPSHOT_BYTES) {
            eligibleFiles.push(relPath);
          }
        } catch {
          // Skip disappearing or unreadable files.
        }
      }

      for (let i = 0; i < eligibleFiles.length; i += 100) {
        const chunk = eligibleFiles.slice(i, i + 100);
        await runGit(['add', '--', ...chunk], repoRoot, undefined, 64 * 1024, indexEnv);
      }
    }

    const treeRes = await runGit(['write-tree'], repoRoot, undefined, 64 * 1024, indexEnv);
    if (treeRes.exitCode !== 0 || !treeRes.stdout.trim()) return undefined;
    return {
      repoRoot,
      treeSha: treeRes.stdout.trim(),
    };
  } finally {
    await rm(tempIndexPath, { force: true }).catch(() => {});
  }
}

export async function diffWorkspaceTreeSnapshots(
  repoRoot: string,
  beforeTree: string,
  afterTree: string,
): Promise<WorkspaceTreeDelta> {
  if (beforeTree === afterTree) {
    return { changedFiles: [], diffStat: '' };
  }

  const [namesRes, statRes] = await Promise.all([
    runGit(['diff', '--name-only', '-z', beforeTree, afterTree], repoRoot, undefined, 128 * 1024),
    runGit(['diff', '--stat', '--no-color', beforeTree, afterTree], repoRoot, undefined, MAX_DELTA_STAT_BYTES),
  ]);

  const changedFiles =
    namesRes.exitCode === 0 && namesRes.stdout
      ? Array.from(new Set(namesRes.stdout.split('\0').filter(Boolean).map(normalizeRelativePath)))
      : [];
  const diffStat = statRes.exitCode === 0 ? statRes.stdout.trim() : '';

  return { changedFiles, diffStat };
}

export async function createForkWorktree(
  cwd: string,
  options: { includeUncommitted: boolean },
): Promise<ManagedWorktree> {
  if (activeWorktrees.size >= MAX_ACTIVE_WORKTREES) {
    throw new Error(
      `Active managed worktree limit reached (${MAX_ACTIVE_WORKTREES}). Clean up existing worktrees with codex_cleanup_worktree first.`,
    );
  }

  const { repoRoot, headSha } = await resolveGitContext(cwd);
  await mkdir(WORKTREE_BASE_DIR, { recursive: true, mode: 0o700 });
  await chmod(WORKTREE_BASE_DIR, 0o700).catch(() => {});

  const worktreeId = `wt-${randomUUID().slice(0, 12)}`;
  const worktreePath = path.join(WORKTREE_BASE_DIR, worktreeId);

  const addRes = await runGit(['worktree', 'add', '--detach', worktreePath, headSha], repoRoot);
  if (addRes.exitCode !== 0) {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
    throw new Error(`Failed to create detached worktree: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
  }

  let baselineSha = headSha;
  let appliedUncommitted = false;

  try {
    if (options.includeUncommitted) {
      const diffRes = await runGit(['diff', 'HEAD', '--binary'], repoRoot, undefined, MAX_DIFF_BYTES * 4);
      if (diffRes.exitCode !== 0) {
        throw new Error(`Failed to read uncommitted diff from ${repoRoot}: ${diffRes.stderr.trim()}`);
      }
      if (diffRes.truncated) {
        throw new Error('Uncommitted diff exceeds worktree snapshot size limit');
      }
      if (diffRes.stdout.length > 0) {
        const applyRes = await runGit(
          ['apply', '--whitespace=nowarn', '--allow-empty', '-'],
          worktreePath,
          diffRes.stdout,
        );
        if (applyRes.exitCode !== 0) {
          throw new Error(`Failed to apply uncommitted diff into worktree: ${applyRes.stderr.trim()}`);
        }
        const commitRes = await runGit(
          [
            '-c',
            'user.name=codex-fork-eval',
            '-c',
            'user.email=codex-fork-eval@local',
            'commit',
            '-a',
            '--no-verify',
            '-m',
            'chore: baseline uncommitted snapshot',
          ],
          worktreePath,
        );
        if (commitRes.exitCode !== 0) {
          throw new Error(`Failed to snapshot baseline commit in worktree: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`);
        }
        const newHead = await runGit(['rev-parse', 'HEAD'], worktreePath, undefined, 64 * 1024);
        if (newHead.exitCode !== 0 || !newHead.stdout.trim()) {
          throw new Error('Failed to resolve baseline HEAD inside worktree');
        }
        baselineSha = newHead.stdout.trim();
        appliedUncommitted = true;
      }
    }

    const managed: ManagedWorktree = {
      worktreeId,
      repoRoot,
      worktreePath,
      baselineSha,
      appliedUncommitted,
      createdAt: new Date().toISOString(),
    };
    activeWorktrees.set(worktreeId, managed);
    return managed;
  } catch (error) {
    await runGit(['worktree', 'remove', '--force', worktreePath], repoRoot).catch(() => {});
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
    await runGit(['worktree', 'prune'], repoRoot).catch(() => {});
    throw error;
  }
}

export async function captureWorktreeChanges(
  worktreePath: string,
  baselineSha: string,
  maxDiffBytes = MAX_DIFF_BYTES,
): Promise<CapturedWorktreeDiff> {
  const statusRes = await runGit(['status', '--porcelain=v1', '--untracked-files=all', '-z'], worktreePath);
  const changedFiles: string[] = [];
  const untrackedFiles: string[] = [];

  if (statusRes.exitCode === 0 && statusRes.stdout) {
    const entries = statusRes.stdout.split('\0').filter(Boolean);
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry.length < 4) continue;
      const code = entry.slice(0, 2);
      const filePath = entry.slice(3);
      if (code === '??') {
        untrackedFiles.push(filePath);
        changedFiles.push(filePath);
      } else {
        changedFiles.push(filePath);
        if (code.includes('R') || code.includes('C')) {
          i += 1; // skip original rename/copy path token in -z output
        }
      }
    }
  }

  const statRes = await runGit(['diff', '--stat', baselineSha], worktreePath, undefined, 64 * 1024);
  const diffStat = statRes.exitCode === 0 ? statRes.stdout.trim() : '';

  const diffRes = await runGit(['diff', baselineSha], worktreePath, undefined, maxDiffBytes + 1024);
  let diffTruncated = diffRes.truncated;
  const diffChunks: Buffer[] = [];
  let usedBytes = 0;

  const pushChunk = (text: string) => {
    if (!text) return;
    const buf = Buffer.from(text, 'utf8');
    if (usedBytes >= maxDiffBytes) {
      diffTruncated = true;
      return;
    }
    const remaining = maxDiffBytes - usedBytes;
    if (buf.length > remaining) {
      diffTruncated = true;
      diffChunks.push(buf.subarray(0, remaining));
      usedBytes += remaining;
    } else {
      diffChunks.push(buf);
      usedBytes += buf.length;
    }
  };

  if (diffRes.stdout) {
    pushChunk(diffRes.stdout);
  }

  for (const relPath of untrackedFiles) {
    if (usedBytes >= maxDiffBytes) {
      diffTruncated = true;
      break;
    }
    const untrackedDiff = await runGit(
      ['diff', '--no-index', '--', '/dev/null', relPath],
      worktreePath,
      undefined,
      maxDiffBytes - usedBytes + 1024,
    );
    // `git diff --no-index` returns exitCode 1 when differences exist.
    if ((untrackedDiff.exitCode === 0 || untrackedDiff.exitCode === 1) && untrackedDiff.stdout) {
      if (usedBytes > 0) pushChunk('\n');
      pushChunk(untrackedDiff.stdout);
      if (untrackedDiff.truncated) diffTruncated = true;
    }
  }

  return {
    changedFiles: Array.from(new Set(changedFiles)),
    untrackedFiles: Array.from(new Set(untrackedFiles)),
    diffStat,
    diff: Buffer.concat(diffChunks).toString('utf8').trim(),
    diffTruncated,
  };
}

export async function removeForkWorktree(worktreeId: string): Promise<{ removed: boolean; worktreePath?: string }> {
  const entry = activeWorktrees.get(worktreeId);
  if (!entry) {
    return { removed: false };
  }

  const removeRes = await runGit(['worktree', 'remove', '--force', entry.worktreePath], entry.repoRoot);
  await rm(entry.worktreePath, { recursive: true, force: true }).catch(() => {});
  await runGit(['worktree', 'prune'], entry.repoRoot).catch(() => {});
  activeWorktrees.delete(worktreeId);

  if (removeRes.exitCode !== 0 && removeRes.stderr.trim()) {
    // Directory was forcefully removed and pruned; keep return clean.
  }
  return { removed: true, worktreePath: entry.worktreePath };
}

export async function removeAllForkWorktrees(): Promise<string[]> {
  const ids = Array.from(activeWorktrees.keys());
  const removed: string[] = [];
  for (const id of ids) {
    const res = await removeForkWorktree(id);
    if (res.removed) removed.push(id);
  }
  return removed;
}
