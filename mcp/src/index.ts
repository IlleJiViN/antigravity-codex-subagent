import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import {
  acquireRunSlot,
  assertNotRecursiveInvocation,
  buildCodexChildEnv,
  buildDelegateArgs,
  buildForkArgs,
  buildResumeArgs,
  buildReviewArgs,
  describeProgressEvent,
  findCodex,
  formatToolOutput,
  parseCodexJsonl,
  resolveRuntimeConfig,
  runProcess,
  tryParseJsonObject,
} from './codex.js';
import {
  DEFAULT_JUDGMENT_SCHEMA,
  VERSION,
  assertExistingDirectory,
  assertReadableFile,
  codexCheckInputSchema,
  codexCleanupWorktreeInputSchema,
  codexDelegateInputSchema,
  codexForkEvalInputSchema,
  codexResumeInputSchema,
  codexReviewInputSchema,
  evaluatePathBoundaries,
  isInsideGitRepo,
  writeTempOutputSchema,
  type PathBoundaryViolation,
} from './validation.js';
import {
  captureGitStatusSnapshot,
  captureWorkspaceTreeSnapshot,
  captureWorktreeChanges,
  createForkWorktree,
  diffWorkspaceTreeSnapshots,
  getActiveWorktree,
  listActiveWorktrees,
  removeAllForkWorktrees,
  removeForkWorktree,
} from './worktree.js';

function errorResult(message: string, structuredContent?: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: message }],
    ...(structuredContent ? { structuredContent } : {}),
    isError: true,
  };
}

type NotificationContext = {
  mcpReq?: {
    _meta?: { progressToken?: string | number };
    notify?: (notification: { method: string; params?: Record<string, unknown> }) => Promise<void>;
  };
};

function createProgressReporter(ctx?: NotificationContext): ((line: string) => void) | undefined {
  const progressToken = ctx?.mcpReq?._meta?.progressToken;
  const notify = ctx?.mcpReq?.notify;
  if (progressToken === undefined || typeof notify !== 'function') {
    return undefined;
  }

  let step = 0;
  return (line: string) => {
    const message = describeProgressEvent(line);
    if (!message) return;
    step += 1;
    void notify({
      method: 'notifications/progress',
      params: {
        progressToken,
        progress: step,
        message,
      },
    }).catch(() => {});
  };
}

function formatBoundaryViolations(violations: PathBoundaryViolation[]): string {
  return violations
    .map((v) =>
      v.reason === 'forbidden'
        ? `- ${v.path} (matched forbidden pattern: ${v.matchedPattern})`
        : `- ${v.path} (outside allowedPaths)`,
    )
    .join('\n');
}

export function createServer(): McpServer {
  const server = new McpServer(
    { name: 'codex-subagent-mcp', version: VERSION },
    {
      instructions:
        'Use codex_check before first delegation. Default codex_delegate and codex_resume to read-only sandbox; use workspace-write only when explicitly authorized, and pass allowedPaths/forbiddenPaths when scope boundaries are clear. Use codex_fork_eval for isolated trial patches and evaluation inside disposable Git worktrees (cleaned up automatically by default, or manually via codex_cleanup_worktree). Use codex_review for read-only diff/commit reviews. Keep delegations bounded, user-initiated, and independently verified.',
    },
  );

  server.registerTool(
    'codex_check',
    {
      title: 'Check Codex CLI',
      description:
        'Verify that OpenAI Codex CLI (`codex`) is installed, inspect its version, check authentication status, and report runtime defaults.',
      inputSchema: codexCheckInputSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const runtimeConfig = resolveRuntimeConfig();
      const { env: childEnv, strippedVars } = buildCodexChildEnv(runtimeConfig.authMode);

      const executable = await findCodex();
      if (!executable) {
        return errorResult(
          'Codex CLI was not found. Install `@openai/codex` and run `codex login` first.',
          {
            available: false,
            authenticated: false,
            defaultModel: runtimeConfig.defaultModel ?? null,
            defaultReasoningEffort: runtimeConfig.defaultReasoningEffort ?? null,
            authMode: runtimeConfig.authMode,
            strippedApiEnvVars: strippedVars,
          },
        );
      }

      const [versionRes, authRes] = await Promise.all([
        runProcess(executable, ['--version'], { cwd: process.cwd(), timeoutMs: 10_000, env: childEnv }),
        runProcess(executable, ['login', 'status'], { cwd: process.cwd(), timeoutMs: 10_000, env: childEnv }),
      ]);

      const version = versionRes.stdout.trim() || versionRes.stderr.trim() || 'unknown';
      const authStatus = [authRes.stdout.trim(), authRes.stderr.trim()].filter(Boolean).join('\n') || 'unknown';
      const authenticated = authRes.exitCode === 0 && !authRes.timedOut;

      const metaLines = [
        `Auth mode: ${runtimeConfig.authMode}${strippedVars.length ? ` (stripped env: ${strippedVars.join(', ')})` : ''}`,
        `Default model: ${runtimeConfig.defaultModel ?? '(CLI default)'}`,
        `Default effort: ${runtimeConfig.defaultReasoningEffort ?? '(CLI default)'}`,
      ];

      if (!authenticated) {
        return errorResult(
          `Codex CLI is installed at ${executable} (${version}), but authentication check failed (${authStatus}). Run \`codex login\` first.\n${metaLines.join('\n')}`,
          {
            available: true,
            authenticated: false,
            executable,
            version,
            authStatus,
            defaultModel: runtimeConfig.defaultModel ?? null,
            defaultReasoningEffort: runtimeConfig.defaultReasoningEffort ?? null,
            authMode: runtimeConfig.authMode,
            strippedApiEnvVars: strippedVars,
          },
        );
      }

      return {
        content: [
          {
            type: 'text',
            text: `Codex CLI is available at: ${executable}\nVersion: ${version}\nAuth: ${authStatus}\n${metaLines.join('\n')}`,
          },
        ],
        structuredContent: {
          available: true,
          authenticated: true,
          executable,
          version,
          authStatus,
          defaultModel: runtimeConfig.defaultModel ?? null,
          defaultReasoningEffort: runtimeConfig.defaultReasoningEffort ?? null,
          authMode: runtimeConfig.authMode,
          strippedApiEnvVars: strippedVars,
        },
      };
    },
  );

  server.registerTool(
    'codex_delegate',
    {
      title: 'Delegate to Codex',
      description:
        'Run one bounded prompt through OpenAI Codex CLI (`codex exec`) in non-interactive mode and return the response, net-delta diff/boundary audit, and threadId.',
      inputSchema: codexDelegateInputSchema,
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async (input, ctx) => {
      try {
        assertNotRecursiveInvocation();
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }

      const executable = await findCodex();
      if (!executable) {
        return errorResult('Codex CLI was not found. Run codex_check for installation guidance.');
      }

      let releaseSlot: (() => void) | undefined;
      let schemaHandle: { filePath: string; cleanup: () => Promise<void> } | undefined;

      try {
        const resolvedCwd = await assertExistingDirectory(input.cwd, 'Workspace');
        if (input.worktree && !(await isInsideGitRepo(resolvedCwd))) {
          return errorResult(`worktree=true requires a Git repository, but none was found at or above: ${resolvedCwd}`);
        }

        const resolvedAddDirs = input.addDirs
          ? await Promise.all(input.addDirs.map((dir) => assertExistingDirectory(dir, 'addDirs entry')))
          : undefined;
        const resolvedImages = input.images
          ? await Promise.all(input.images.map((img) => assertReadableFile(img, 'Image')))
          : undefined;

        const runtimeConfig = resolveRuntimeConfig();
        const effectiveModel = input.model ?? runtimeConfig.defaultModel;
        const effectiveEffort = input.reasoningEffort ?? runtimeConfig.defaultReasoningEffort;
        const { env: childEnv } = buildCodexChildEnv(runtimeConfig.authMode);

        releaseSlot = acquireRunSlot();
        if (input.outputSchema) {
          schemaHandle = await writeTempOutputSchema(input.outputSchema);
        }

        const beforeStatus = input.sandbox === 'read-only' ? await captureGitStatusSnapshot(resolvedCwd) : undefined;
        const beforeTree =
          input.sandbox === 'workspace-write' && !input.worktree
            ? await captureWorkspaceTreeSnapshot(resolvedCwd)
            : undefined;

        const args = buildDelegateArgs({
          cwd: resolvedCwd,
          sandbox: input.sandbox,
          worktree: input.worktree,
          ephemeral: input.ephemeral,
          skipGitRepoCheck: input.skipGitRepoCheck,
          outputSchemaPath: schemaHandle?.filePath,
          model: effectiveModel,
          reasoningEffort: effectiveEffort,
          profile: input.profile,
          forceOpenAiProvider: runtimeConfig.authMode === 'subscription',
          addDirs: resolvedAddDirs,
          images: resolvedImages,
        });

        const result = await runProcess(executable, args, {
          cwd: resolvedCwd,
          timeoutMs: input.timeoutSeconds * 1000,
          stdinText: input.prompt,
          env: childEnv,
          onStdoutLine: createProgressReporter(ctx as NotificationContext),
        });

        const parsed = parseCodexJsonl(result.stdout);

        let readOnlyViolation = false;
        if (beforeStatus) {
          const afterStatus = await captureGitStatusSnapshot(resolvedCwd);
          if (afterStatus && afterStatus.porcelain !== beforeStatus.porcelain) {
            readOnlyViolation = true;
          }
        }

        let deltaChangedFiles: string[] = [];
        let deltaDiffStat = '';
        let boundaryViolations: PathBoundaryViolation[] = [];

        if (beforeTree) {
          const afterTree = await captureWorkspaceTreeSnapshot(resolvedCwd);
          if (afterTree) {
            const delta = await diffWorkspaceTreeSnapshots(beforeTree.repoRoot, beforeTree.treeSha, afterTree.treeSha);
            deltaChangedFiles = delta.changedFiles;
            deltaDiffStat = delta.diffStat;
            boundaryViolations = evaluatePathBoundaries(
              deltaChangedFiles,
              input.allowedPaths,
              input.forbiddenPaths,
            );
          }
        }

        const hasBoundarySpec = Boolean(input.allowedPaths?.length || input.forbiddenPaths?.length);
        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'delegate',
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            timeoutSeconds: input.timeoutSeconds,
            model: effectiveModel,
            reasoningEffort: effectiveEffort,
            authMode: runtimeConfig.authMode,
            readOnlyCheck: beforeStatus ? (readOnlyViolation ? 'violation' : 'clean') : undefined,
            boundaryCheck:
              beforeTree && hasBoundarySpec ? (boundaryViolations.length > 0 ? 'violation' : 'ok') : undefined,
          },
          input.outputFormat,
        );

        const structuredResponse = input.outputSchema ? tryParseJsonObject(parsed.finalMessage) : undefined;

        let textOut = formatted.text;
        if (input.outputFormat === 'text') {
          const extraSections: string[] = [formatted.text];
          if (readOnlyViolation) {
            extraSections.push('Read-only integrity violation: git working tree changed during read-only delegation.');
          }
          if (deltaChangedFiles.length > 0) {
            extraSections.push(
              `Delta changed files (${deltaChangedFiles.length}):\n${deltaChangedFiles.map((f) => `- ${f}`).join('\n')}`,
            );
          }
          if (deltaDiffStat) {
            extraSections.push(`Delta diff stat:\n${deltaDiffStat}`);
          }
          if (boundaryViolations.length > 0) {
            extraSections.push(
              `Boundary violations (${boundaryViolations.length}):\n${formatBoundaryViolations(boundaryViolations)}`,
            );
          }
          textOut = extraSections.join('\n\n');
        }

        const isError = formatted.isError || readOnlyViolation || boundaryViolations.length > 0;

        return {
          content: [{ type: 'text', text: textOut }],
          structuredContent: {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            truncated: result.truncated,
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            model: effectiveModel ?? null,
            reasoningEffort: effectiveEffort ?? null,
            authMode: runtimeConfig.authMode,
            threadId: parsed.threadId ?? null,
            worktreePath: parsed.worktreePath ?? null,
            structuredResponse: structuredResponse ?? null,
            deltaChangedFiles,
            deltaDiffStat,
            boundaryViolations,
            readOnlyViolation,
            usage: parsed.usage ?? null,
            warnings: parsed.warnings,
          },
          isError,
        };
      } catch (error) {
        return errorResult(
          `Codex delegation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        await schemaHandle?.cleanup();
        releaseSlot?.();
      }
    },
  );

  server.registerTool(
    'codex_resume',
    {
      title: 'Resume Codex Session',
      description:
        'Continue an existing Codex session by sessionId/threadId via `codex exec resume` while explicitly clamping sandbox_mode and auditing net-delta changes.',
      inputSchema: codexResumeInputSchema,
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async (input, ctx) => {
      try {
        assertNotRecursiveInvocation();
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }

      const executable = await findCodex();
      if (!executable) {
        return errorResult('Codex CLI was not found. Run codex_check for installation guidance.');
      }

      let releaseSlot: (() => void) | undefined;
      let schemaHandle: { filePath: string; cleanup: () => Promise<void> } | undefined;

      try {
        const resolvedCwd = await assertExistingDirectory(input.cwd, 'Workspace');
        if (input.worktree && !(await isInsideGitRepo(resolvedCwd))) {
          return errorResult(`worktree=true requires a Git repository, but none was found at or above: ${resolvedCwd}`);
        }

        const resolvedImages = input.images
          ? await Promise.all(input.images.map((img) => assertReadableFile(img, 'Image')))
          : undefined;

        const runtimeConfig = resolveRuntimeConfig();
        const effectiveModel = input.model ?? runtimeConfig.defaultModel;
        const effectiveEffort = input.reasoningEffort ?? runtimeConfig.defaultReasoningEffort;
        const { env: childEnv } = buildCodexChildEnv(runtimeConfig.authMode);

        releaseSlot = acquireRunSlot();
        if (input.outputSchema) {
          schemaHandle = await writeTempOutputSchema(input.outputSchema);
        }

        const beforeStatus = input.sandbox === 'read-only' ? await captureGitStatusSnapshot(resolvedCwd) : undefined;
        const beforeTree =
          input.sandbox === 'workspace-write' && !input.worktree
            ? await captureWorkspaceTreeSnapshot(resolvedCwd)
            : undefined;

        const args = buildResumeArgs({
          sessionId: input.sessionId,
          sandbox: input.sandbox,
          worktree: input.worktree,
          ephemeral: input.ephemeral,
          skipGitRepoCheck: input.skipGitRepoCheck,
          outputSchemaPath: schemaHandle?.filePath,
          model: effectiveModel,
          reasoningEffort: effectiveEffort,
          forceOpenAiProvider: runtimeConfig.authMode === 'subscription',
          images: resolvedImages,
        });

        const result = await runProcess(executable, args, {
          cwd: resolvedCwd,
          timeoutMs: input.timeoutSeconds * 1000,
          stdinText: input.prompt,
          env: childEnv,
          onStdoutLine: createProgressReporter(ctx as NotificationContext),
        });

        const parsed = parseCodexJsonl(result.stdout);

        let readOnlyViolation = false;
        if (beforeStatus) {
          const afterStatus = await captureGitStatusSnapshot(resolvedCwd);
          if (afterStatus && afterStatus.porcelain !== beforeStatus.porcelain) {
            readOnlyViolation = true;
          }
        }

        let deltaChangedFiles: string[] = [];
        let deltaDiffStat = '';
        let boundaryViolations: PathBoundaryViolation[] = [];

        if (beforeTree) {
          const afterTree = await captureWorkspaceTreeSnapshot(resolvedCwd);
          if (afterTree) {
            const delta = await diffWorkspaceTreeSnapshots(beforeTree.repoRoot, beforeTree.treeSha, afterTree.treeSha);
            deltaChangedFiles = delta.changedFiles;
            deltaDiffStat = delta.diffStat;
            boundaryViolations = evaluatePathBoundaries(
              deltaChangedFiles,
              input.allowedPaths,
              input.forbiddenPaths,
            );
          }
        }

        const hasBoundarySpec = Boolean(input.allowedPaths?.length || input.forbiddenPaths?.length);
        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'resume',
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            timeoutSeconds: input.timeoutSeconds,
            model: effectiveModel,
            reasoningEffort: effectiveEffort,
            authMode: runtimeConfig.authMode,
            readOnlyCheck: beforeStatus ? (readOnlyViolation ? 'violation' : 'clean') : undefined,
            boundaryCheck:
              beforeTree && hasBoundarySpec ? (boundaryViolations.length > 0 ? 'violation' : 'ok') : undefined,
          },
          input.outputFormat,
        );

        const structuredResponse = input.outputSchema ? tryParseJsonObject(parsed.finalMessage) : undefined;

        let textOut = formatted.text;
        if (input.outputFormat === 'text') {
          const extraSections: string[] = [formatted.text];
          if (readOnlyViolation) {
            extraSections.push('Read-only integrity violation: git working tree changed during read-only resume.');
          }
          if (deltaChangedFiles.length > 0) {
            extraSections.push(
              `Delta changed files (${deltaChangedFiles.length}):\n${deltaChangedFiles.map((f) => `- ${f}`).join('\n')}`,
            );
          }
          if (deltaDiffStat) {
            extraSections.push(`Delta diff stat:\n${deltaDiffStat}`);
          }
          if (boundaryViolations.length > 0) {
            extraSections.push(
              `Boundary violations (${boundaryViolations.length}):\n${formatBoundaryViolations(boundaryViolations)}`,
            );
          }
          textOut = extraSections.join('\n\n');
        }

        const isError = formatted.isError || readOnlyViolation || boundaryViolations.length > 0;

        return {
          content: [{ type: 'text', text: textOut }],
          structuredContent: {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            truncated: result.truncated,
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            model: effectiveModel ?? null,
            reasoningEffort: effectiveEffort ?? null,
            authMode: runtimeConfig.authMode,
            threadId: parsed.threadId ?? input.sessionId,
            worktreePath: parsed.worktreePath ?? null,
            structuredResponse: structuredResponse ?? null,
            deltaChangedFiles,
            deltaDiffStat,
            boundaryViolations,
            readOnlyViolation,
            usage: parsed.usage ?? null,
            warnings: parsed.warnings,
          },
          isError,
        };
      } catch (error) {
        return errorResult(
          `Codex resume failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        await schemaHandle?.cleanup();
        releaseSlot?.();
      }
    },
  );

  server.registerTool(
    'codex_review',
    {
      title: 'Review with Codex',
      description:
        'Run a non-interactive read-only code review via `codex exec review`. Targets (uncommitted, base, commit, prompt) are mutually exclusive.',
      inputSchema: codexReviewInputSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (input, ctx) => {
      try {
        assertNotRecursiveInvocation();
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }

      const executable = await findCodex();
      if (!executable) {
        return errorResult('Codex CLI was not found. Run codex_check for installation guidance.');
      }

      let releaseSlot: (() => void) | undefined;

      try {
        const resolvedCwd = await assertExistingDirectory(input.cwd, 'Workspace');
        if (!input.skipGitRepoCheck && !(await isInsideGitRepo(resolvedCwd))) {
          return errorResult(
            `codex_review expects a Git repository at or above: ${resolvedCwd} (or set skipGitRepoCheck=true).`,
          );
        }

        const runtimeConfig = resolveRuntimeConfig();
        const effectiveModel = input.model ?? runtimeConfig.defaultModel;
        const effectiveEffort = input.reasoningEffort ?? runtimeConfig.defaultReasoningEffort;
        const { env: childEnv } = buildCodexChildEnv(runtimeConfig.authMode);

        const { args, stdinPrompt } = buildReviewArgs({
          uncommitted: input.uncommitted,
          base: input.base,
          commit: input.commit,
          prompt: input.prompt,
          title: input.title,
          ephemeral: input.ephemeral,
          skipGitRepoCheck: input.skipGitRepoCheck,
          model: effectiveModel,
          reasoningEffort: effectiveEffort,
          forceOpenAiProvider: runtimeConfig.authMode === 'subscription',
        });

        releaseSlot = acquireRunSlot();
        const beforeStatus = await captureGitStatusSnapshot(resolvedCwd);

        const result = await runProcess(executable, args, {
          cwd: resolvedCwd,
          timeoutMs: input.timeoutSeconds * 1000,
          stdinText: stdinPrompt,
          env: childEnv,
          onStdoutLine: createProgressReporter(ctx as NotificationContext),
        });

        const parsed = parseCodexJsonl(result.stdout);

        let readOnlyViolation = false;
        if (beforeStatus) {
          const afterStatus = await captureGitStatusSnapshot(resolvedCwd);
          if (afterStatus && afterStatus.porcelain !== beforeStatus.porcelain) {
            readOnlyViolation = true;
          }
        }

        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'review',
            sandbox: 'read-only',
            cwd: resolvedCwd,
            worktree: false,
            timeoutSeconds: input.timeoutSeconds,
            model: effectiveModel,
            reasoningEffort: effectiveEffort,
            authMode: runtimeConfig.authMode,
            readOnlyCheck: beforeStatus ? (readOnlyViolation ? 'violation' : 'clean') : undefined,
          },
          input.outputFormat,
        );

        const textOut =
          readOnlyViolation && input.outputFormat === 'text'
            ? `${formatted.text}\n\nRead-only integrity violation: git working tree changed during codex_review.`
            : formatted.text;

        return {
          content: [{ type: 'text', text: textOut }],
          structuredContent: {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            truncated: result.truncated,
            sandbox: 'read-only',
            cwd: resolvedCwd,
            model: effectiveModel ?? null,
            reasoningEffort: effectiveEffort ?? null,
            authMode: runtimeConfig.authMode,
            threadId: parsed.threadId ?? null,
            readOnlyViolation,
            usage: parsed.usage ?? null,
            warnings: parsed.warnings,
          },
          isError: formatted.isError || readOnlyViolation,
        };
      } catch (error) {
        return errorResult(
          `Codex review failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        releaseSlot?.();
      }
    },
  );

  server.registerTool(
    'codex_fork_eval',
    {
      title: 'Fork, Evaluate, and Discard Worktree',
      description:
        'Create a disposable detached Git worktree, run Codex (optionally forking a sessionId and/or capturing structured judgment), extract diff/status and path boundary audit for Antigravity evaluation, and automatically delete the temporary worktree (unless cleanup=false).',
      inputSchema: codexForkEvalInputSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (input, ctx) => {
      try {
        assertNotRecursiveInvocation();
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }

      const executable = await findCodex();
      if (!executable) {
        return errorResult('Codex CLI was not found. Run codex_check for installation guidance.');
      }

      if (input.sessionId && input.profile) {
        return errorResult('profile is not supported when sessionId is provided (codex exec fork does not accept -p/--profile).');
      }

      let releaseSlot: (() => void) | undefined;
      let schemaHandle: { filePath: string; cleanup: () => Promise<void> } | undefined;
      let worktree: Awaited<ReturnType<typeof createForkWorktree>> | undefined;

      try {
        const resolvedCwd = await assertExistingDirectory(input.cwd, 'Workspace');
        if (!(await isInsideGitRepo(resolvedCwd))) {
          return errorResult(`codex_fork_eval requires a Git repository, but none was found at or above: ${resolvedCwd}`);
        }

        const resolvedImages = input.images
          ? await Promise.all(input.images.map((img) => assertReadableFile(img, 'Image')))
          : undefined;

        const runtimeConfig = resolveRuntimeConfig();
        const effectiveModel = input.model ?? runtimeConfig.defaultModel;
        const effectiveEffort = input.reasoningEffort ?? runtimeConfig.defaultReasoningEffort;
        const { env: childEnv } = buildCodexChildEnv(runtimeConfig.authMode);

        releaseSlot = acquireRunSlot();

        const effectiveSchema = input.outputSchema ?? (input.structuredJudgment ? DEFAULT_JUDGMENT_SCHEMA : undefined);
        if (effectiveSchema) {
          schemaHandle = await writeTempOutputSchema(effectiveSchema);
        }

        worktree = await createForkWorktree(resolvedCwd, {
          includeUncommitted: input.includeUncommitted,
        });

        const args = input.sessionId
          ? buildForkArgs({
              sessionId: input.sessionId,
              sandbox: input.sandbox,
              ephemeral: input.ephemeral,
              skipGitRepoCheck: false,
              outputSchemaPath: schemaHandle?.filePath,
              model: effectiveModel,
              reasoningEffort: effectiveEffort,
              forceOpenAiProvider: runtimeConfig.authMode === 'subscription',
              images: resolvedImages,
            })
          : buildDelegateArgs({
              cwd: worktree.worktreePath,
              sandbox: input.sandbox,
              worktree: false,
              ephemeral: input.ephemeral,
              skipGitRepoCheck: false,
              outputSchemaPath: schemaHandle?.filePath,
              model: effectiveModel,
              reasoningEffort: effectiveEffort,
              profile: input.profile,
              forceOpenAiProvider: runtimeConfig.authMode === 'subscription',
              images: resolvedImages,
            });

        const result = await runProcess(executable, args, {
          cwd: worktree.worktreePath,
          timeoutMs: input.timeoutSeconds * 1000,
          stdinText: input.prompt,
          env: childEnv,
          onStdoutLine: createProgressReporter(ctx as NotificationContext),
        });

        const parsed = parseCodexJsonl(result.stdout);
        const captured = await captureWorktreeChanges(worktree.worktreePath, worktree.baselineSha);
        const judgment = effectiveSchema ? tryParseJsonObject(parsed.finalMessage) : undefined;
        const readOnlyViolation = input.sandbox === 'read-only' && captured.changedFiles.length > 0;
        const boundaryViolations = evaluatePathBoundaries(
          captured.changedFiles,
          input.allowedPaths,
          input.forbiddenPaths,
        );

        let cleanedUp = false;
        let cleanupWarning: string | undefined;
        if (input.cleanup) {
          try {
            await removeForkWorktree(worktree.worktreeId);
            cleanedUp = true;
          } catch (cleanupErr) {
            cleanupWarning = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          }
        }

        const hasBoundarySpec = Boolean(input.allowedPaths?.length || input.forbiddenPaths?.length);
        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'fork_eval',
            sandbox: input.sandbox,
            cwd: worktree.worktreePath,
            worktree: true,
            timeoutSeconds: input.timeoutSeconds,
            model: effectiveModel,
            reasoningEffort: effectiveEffort,
            authMode: runtimeConfig.authMode,
            readOnlyCheck: input.sandbox === 'read-only' ? (readOnlyViolation ? 'violation' : 'clean') : undefined,
            boundaryCheck: hasBoundarySpec ? (boundaryViolations.length > 0 ? 'violation' : 'ok') : undefined,
          },
          input.outputFormat,
        );

        let textOut = formatted.text;
        if (input.outputFormat === 'text') {
          const evalSections: string[] = [formatted.text];
          if (readOnlyViolation) {
            evalSections.push('Read-only integrity violation: files were changed inside read-only fork_eval worktree.');
          }
          if (captured.changedFiles.length > 0) {
            evalSections.push(`Changed files (${captured.changedFiles.length}):\n${captured.changedFiles.map((f) => `- ${f}`).join('\n')}`);
          } else {
            evalSections.push('Changed files: (none)');
          }
          if (captured.diffStat) {
            evalSections.push(`Diff stat:\n${captured.diffStat}`);
          }
          if (boundaryViolations.length > 0) {
            evalSections.push(
              `Boundary violations (${boundaryViolations.length}):\n${formatBoundaryViolations(boundaryViolations)}`,
            );
          }
          if (captured.diff) {
            evalSections.push(
              `Diff${captured.diffTruncated ? ' [truncated at 256 KiB]' : ''}:\n\`\`\`diff\n${captured.diff}\n\`\`\``,
            );
          }
          evalSections.push(
            cleanedUp
              ? `Worktree status: cleaned up (${worktree.worktreeId})`
              : `Worktree status: retained for manual evaluation (worktreeId=${worktree.worktreeId}, path=${worktree.worktreePath})`,
          );
          if (cleanupWarning) {
            evalSections.push(`Cleanup warning: ${cleanupWarning}`);
          }
          textOut = evalSections.join('\n\n');
        }

        const isError = formatted.isError || readOnlyViolation || boundaryViolations.length > 0;

        return {
          content: [{ type: 'text', text: textOut }],
          structuredContent: {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            truncated: result.truncated,
            sandbox: input.sandbox,
            model: effectiveModel ?? null,
            reasoningEffort: effectiveEffort ?? null,
            authMode: runtimeConfig.authMode,
            repoRoot: worktree.repoRoot,
            worktreeId: worktree.worktreeId,
            worktreePath: cleanedUp ? null : worktree.worktreePath,
            appliedUncommitted: worktree.appliedUncommitted,
            cleanedUp,
            threadId: parsed.threadId ?? null,
            judgment: judgment ?? null,
            changedFiles: captured.changedFiles,
            untrackedFiles: captured.untrackedFiles,
            diffStat: captured.diffStat,
            diff: captured.diff,
            diffTruncated: captured.diffTruncated,
            boundaryViolations,
            readOnlyViolation,
            usage: parsed.usage ?? null,
            warnings: cleanupWarning ? [...parsed.warnings, cleanupWarning] : parsed.warnings,
          },
          isError,
        };
      } catch (error) {
        if (worktree && input.cleanup) {
          await removeForkWorktree(worktree.worktreeId).catch(() => {});
        }
        return errorResult(
          `Codex fork_eval failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        await schemaHandle?.cleanup();
        releaseSlot?.();
      }
    },
  );

  server.registerTool(
    'codex_cleanup_worktree',
    {
      title: 'Clean Up Managed Fork Worktree',
      description: 'Remove one or all disposable Git worktrees previously retained by `codex_fork_eval` with cleanup=false.',
      inputSchema: codexCleanupWorktreeInputSchema,
      annotations: {
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    async (input) => {
      try {
        if (input.all) {
          const removedIds = await removeAllForkWorktrees();
          return {
            content: [
              {
                type: 'text',
                text: removedIds.length
                  ? `Removed ${removedIds.length} managed worktree(s): ${removedIds.join(', ')}`
                  : 'No active managed fork worktrees to clean up.',
              },
            ],
            structuredContent: {
              removedIds,
              remainingCount: listActiveWorktrees().length,
            },
          };
        }

        if (!input.worktreeId) {
          return errorResult('Provide worktreeId or set all=true.');
        }

        const existing = getActiveWorktree(input.worktreeId);
        if (!existing) {
          return errorResult(`Unknown or already cleaned-up worktreeId: ${input.worktreeId}`);
        }

        const res = await removeForkWorktree(input.worktreeId);
        return {
          content: [
            {
              type: 'text',
              text: res.removed
                ? `Removed managed fork worktree ${input.worktreeId} (${res.worktreePath ?? ''}).`
                : `Worktree ${input.worktreeId} was not active.`,
            },
          ],
          structuredContent: {
            removedIds: res.removed ? [input.worktreeId] : [],
            remainingCount: listActiveWorktrees().length,
          },
        };
      } catch (error) {
        return errorResult(
          `Failed to clean up worktree: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  return server;
}

void serveStdio(createServer);
console.error(`codex-subagent MCP server ${VERSION} running on stdio`);
