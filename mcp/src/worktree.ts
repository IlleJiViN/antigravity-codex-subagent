import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runProcess } from './codex.js';
import { MAX_ACTIVE_WORKTREES, MAX_DIFF_BYTES } from './validation.js';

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

const WORKTREE_BASE_DIR = path.join(os.tmpdir(), 'antigravity-codex-worktrees');
const activeWorktrees = new Map<string, ManagedWorktree>();
let pendingWorktreeCreations = 0;
const pendingWorktreeIds = new Set<string>();

function isManagedWorktree(value: unknown): value is ManagedWorktree {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<ManagedWorktree>;
  return (
    typeof entry.worktreeId === 'string' &&
    /^wt-[a-f0-9]{8}-[a-f0-9]{3}$/i.test(entry.worktreeId) &&
    typeof entry.repoRoot === 'string' &&
    path.isAbsolute(entry.repoRoot) &&
    entry.worktreePath === path.join(WORKTREE_BASE_DIR, entry.worktreeId) &&
    typeof entry.baselineSha === 'string' &&
    typeof entry.appliedUncommitted === 'boolean' &&
    typeof entry.createdAt === 'string'
  );
}

function worktreeMetadataPath(worktreeId: string): string {
  return path.join(WORKTREE_BASE_DIR, `${worktreeId}.json`);
}

async function persistWorktree(entry: ManagedWorktree): Promise<void> {
  const destination = worktreeMetadataPath(entry.worktreeId);
  const temporaryPath = `${destination}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(entry), { encoding: 'utf8', mode: 0o600 });
  await rename(temporaryPath, destination);
}

async function refreshActiveWorktrees(): Promise<void> {
  const discoveredWorktreeIds = new Set<string>();
  try {
    const metadataFiles = await readdir(WORKTREE_BASE_DIR, { withFileTypes: true });
    for (const file of metadataFiles) {
      if (!file.isFile() || !/^wt-[a-f0-9]{8}-[a-f0-9]{3}\.json$/i.test(file.name)) continue;
      try {
        const value: unknown = JSON.parse(await readFile(path.join(WORKTREE_BASE_DIR, file.name), 'utf8'));
        if (isManagedWorktree(value)) {
          activeWorktrees.set(value.worktreeId, value);
          discoveredWorktreeIds.add(value.worktreeId);
        }
      } catch {
        // Ignore incomplete or invalid metadata and leave it available for manual recovery.
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  for (const worktreeId of activeWorktrees.keys()) {
    if (!discoveredWorktreeIds.has(worktreeId) && !pendingWorktreeIds.has(worktreeId)) {
      activeWorktrees.delete(worktreeId);
    }
  }
}

export async function listActiveWorktrees(): Promise<ManagedWorktree[]> {
  await refreshActiveWorktrees();
  return Array.from(activeWorktrees.values());
}

export async function getActiveWorktree(worktreeId: string): Promise<ManagedWorktree | undefined> {
  await refreshActiveWorktrees();
  return activeWorktrees.get(worktreeId);
}

async function runGit(args: string[], cwd: string, stdinText?: string, maxOutputBytes = MAX_DIFF_BYTES * 2) {
  return runProcess('git', args, {
    cwd,
    timeoutMs: 30_000,
    stdinText,
    maxOutputBytes,
  });
}

export async function resolveGitContext(cwd: string): Promise<{ repoRoot: string; headSha: string }> {
  const top = await runGit(['rev-parse', '--show-toplevel'], cwd, undefined, 64 * 1024);
  if (top.exitCode !== 0 || !top.stdout.trim()) {
    throw new Error(`Directory is not inside a Git repository: ${cwd}`);
  }
  const repoRoot = top.stdout.trim();
  const head = await runGit(['rev-parse', 'HEAD'], repoRoot, undefined, 64 * 1024);
  if (head.exitCode !== 0 || !head.stdout.trim()) {
    throw new Error(`Git repository has no HEAD commit yet: ${repoRoot}. Create an initial commit before using codex_fork_eval.`);
  }
  return { repoRoot, headSha: head.stdout.trim() };
}

export async function createForkWorktree(
  cwd: string,
  options: { includeUncommitted: boolean },
): Promise<ManagedWorktree> {
  await refreshActiveWorktrees();
  if (activeWorktrees.size + pendingWorktreeCreations >= MAX_ACTIVE_WORKTREES) {
    throw new Error(
      `Active managed worktree limit reached (${MAX_ACTIVE_WORKTREES}). Clean up existing worktrees with codex_cleanup_worktree first.`,
    );
  }
  pendingWorktreeCreations += 1;
  let pendingWorktreeId: string | undefined;

  try {
    const { repoRoot, headSha } = await resolveGitContext(cwd);
    await mkdir(WORKTREE_BASE_DIR, { recursive: true, mode: 0o700 });
    await chmod(WORKTREE_BASE_DIR, 0o700).catch(() => {});

    const worktreeId = `wt-${randomUUID().slice(0, 12)}`;
    pendingWorktreeId = worktreeId;
    const worktreePath = path.join(WORKTREE_BASE_DIR, worktreeId);

    const addRes = await runGit(['worktree', 'add', '--detach', worktreePath, headSha], repoRoot);
    if (addRes.exitCode !== 0) {
      await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
      throw new Error(`Failed to create detached worktree: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
    }

    let baselineSha = headSha;
    let appliedUncommitted = false;
    const managed: ManagedWorktree = {
      worktreeId,
      repoRoot,
      worktreePath,
      baselineSha,
      appliedUncommitted,
      createdAt: new Date().toISOString(),
    };

    try {
      pendingWorktreeIds.add(worktreeId);
      activeWorktrees.set(worktreeId, managed);
      await persistWorktree(managed);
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
      managed.baselineSha = baselineSha;
      managed.appliedUncommitted = appliedUncommitted;
      await persistWorktree(managed);
      return managed;
    } catch (error) {
      await removeForkWorktree(worktreeId).catch(() => {});
      throw error;
    }
  } finally {
    pendingWorktreeCreations -= 1;
    if (pendingWorktreeId) pendingWorktreeIds.delete(pendingWorktreeId);
  }
}

export async function captureWorktreeChanges(
  worktreePath: string,
  baselineSha: string,
  maxDiffBytes = MAX_DIFF_BYTES,
): Promise<CapturedWorktreeDiff> {
  const statusRes = await runGit(['status', '--porcelain=v1', '--untracked-files=all', '-z'], worktreePath);
  if (statusRes.exitCode !== 0 || statusRes.truncated) {
    throw new Error(`Failed to inspect worktree status: ${statusRes.stderr.trim() || 'git status failed or output was truncated'}`);
  }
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
  if (statRes.exitCode !== 0 || statRes.truncated) {
    throw new Error(`Failed to capture worktree diff stat: ${statRes.stderr.trim() || 'git diff --stat failed or output was truncated'}`);
  }
  const diffStat = statRes.exitCode === 0 ? statRes.stdout.trim() : '';

  const diffRes = await runGit(['diff', baselineSha], worktreePath, undefined, maxDiffBytes + 1024);
  if (diffRes.exitCode !== 0) {
    throw new Error(`Failed to capture worktree diff: ${diffRes.stderr.trim() || 'git diff failed'}`);
  }
  let diffTruncated = diffRes.truncated;
  let diffChunks: Buffer[] = [];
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
    if (untrackedDiff.exitCode !== 0 && untrackedDiff.exitCode !== 1) {
      throw new Error(`Failed to capture untracked file diff for ${relPath}: ${untrackedDiff.stderr.trim() || 'git diff failed'}`);
    }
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
  await refreshActiveWorktrees();
  const entry = activeWorktrees.get(worktreeId);
  if (!entry) {
    return { removed: false };
  }

  const removeRes = await runGit(['worktree', 'remove', '--force', entry.worktreePath], entry.repoRoot);
  if (removeRes.exitCode !== 0) {
    await rm(entry.worktreePath, { recursive: true, force: true });
  }
  const pruneRes = await runGit(['worktree', 'prune'], entry.repoRoot);
  if (pruneRes.exitCode !== 0) {
    throw new Error(`Failed to prune worktree metadata: ${pruneRes.stderr.trim() || pruneRes.stdout.trim()}`);
  }
  await rm(worktreeMetadataPath(worktreeId), { force: true });
  activeWorktrees.delete(worktreeId);
  pendingWorktreeIds.delete(worktreeId);
  return { removed: true, worktreePath: entry.worktreePath };
}

export async function removeAllForkWorktrees(): Promise<string[]> {
  await refreshActiveWorktrees();
  const ids = Array.from(activeWorktrees.keys());
  const removed: string[] = [];
  for (const id of ids) {
    const res = await removeForkWorktree(id);
    if (res.removed) removed.push(id);
  }
  return removed;
}
