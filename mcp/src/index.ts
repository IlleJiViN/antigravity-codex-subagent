import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import {
  acquireRunSlot,
  buildDelegateArgs,
  buildForkArgs,
  buildResumeArgs,
  buildReviewArgs,
  extractStructuredJson,
  findCodex,
  formatToolOutput,
  parseCodexJsonl,
  runProcess,
  summarizeJudgment,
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
  isInsideGitRepo,
  writeTempOutputSchema,
} from './validation.js';
import {
  captureWorktreeChanges,
  createForkWorktree,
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

export function createServer(): McpServer {
  const server = new McpServer(
    { name: 'codex-subagent-mcp', version: VERSION },
    {
      instructions:
        'Use codex_check before first delegation. Default codex_delegate and codex_resume to read-only sandbox; use workspace-write only when explicitly authorized. Use codex_fork_eval for isolated trial patches and evaluation inside disposable Git worktrees (cleaned up automatically by default, or manually via codex_cleanup_worktree). Use codex_review for read-only diff/commit reviews. Keep delegations bounded, user-initiated, and independently verified.',
    },
  );

  server.registerTool(
    'codex_check',
    {
      title: 'Check Codex CLI',
      description: 'Verify that OpenAI Codex CLI (`codex`) is installed, inspect its version, and check authentication status.',
      inputSchema: codexCheckInputSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const executable = await findCodex();
      if (!executable) {
        return errorResult(
          'Codex CLI was not found. Install `@openai/codex` and run `codex login` first.',
          { available: false, authenticated: false },
        );
      }

      const [versionRes, authRes] = await Promise.all([
        runProcess(executable, ['--version'], { cwd: process.cwd(), timeoutMs: 10_000 }),
        runProcess(executable, ['login', 'status'], { cwd: process.cwd(), timeoutMs: 10_000 }),
      ]);

      const version = versionRes.stdout.trim() || versionRes.stderr.trim() || 'unknown';
      const authStatus = [authRes.stdout.trim(), authRes.stderr.trim()].filter(Boolean).join('\n') || 'unknown';
      const authenticated = authRes.exitCode === 0 && !authRes.timedOut;

      if (!authenticated) {
        return errorResult(
          `Codex CLI is installed at ${executable} (${version}), but authentication check failed (${authStatus}). Run \`codex login\` first.`,
          {
            available: true,
            authenticated: false,
            executable,
            version,
            authStatus,
          },
        );
      }

      return {
        content: [
          {
            type: 'text',
            text: `Codex CLI is available at: ${executable}\nVersion: ${version}\nAuth: ${authStatus}`,
          },
        ],
        structuredContent: {
          available: true,
          authenticated: true,
          executable,
          version,
          authStatus,
        },
      };
    },
  );

  server.registerTool(
    'codex_delegate',
    {
      title: 'Delegate to Codex',
      description:
        'Run one bounded prompt through OpenAI Codex CLI (`codex exec`) in non-interactive mode and return the response and threadId.',
      inputSchema: codexDelegateInputSchema,
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async (input) => {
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

        releaseSlot = acquireRunSlot();
        if (input.outputSchema) {
          schemaHandle = await writeTempOutputSchema(input.outputSchema);
        }

        const args = buildDelegateArgs({
          cwd: resolvedCwd,
          sandbox: input.sandbox,
          worktree: input.worktree,
          ephemeral: input.ephemeral,
          skipGitRepoCheck: input.skipGitRepoCheck,
          outputSchemaPath: schemaHandle?.filePath,
          model: input.model,
          reasoningEffort: input.reasoningEffort,
          profile: input.profile,
          addDirs: resolvedAddDirs,
          images: resolvedImages,
        });

        const result = await runProcess(executable, args, {
          cwd: resolvedCwd,
          timeoutMs: input.timeoutSeconds * 1000,
          stdinText: input.prompt,
        });

        const parsed = parseCodexJsonl(result.stdout);
        const structuredResponse = input.outputSchema
          ? extractStructuredJson(parsed.agentMessages, parsed.finalMessage)
          : undefined;
        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'delegate',
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            timeoutSeconds: input.timeoutSeconds,
            structuredJsonCheck: input.outputSchema ? (structuredResponse ? 'ok' : 'unparsed') : undefined,
          },
          input.outputFormat,
        );

        return {
          content: [{ type: 'text', text: formatted.text }],
          structuredContent: {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            truncated: result.truncated,
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            threadId: parsed.threadId ?? null,
            worktreePath: parsed.worktreePath ?? null,
            structuredResponse: structuredResponse ?? null,
            usage: parsed.usage ?? null,
            warnings: parsed.warnings,
          },
          isError: formatted.isError,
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
        'Continue an existing Codex session by sessionId/threadId via `codex exec resume` while explicitly clamping sandbox_mode.',
      inputSchema: codexResumeInputSchema,
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async (input) => {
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

        releaseSlot = acquireRunSlot();
        if (input.outputSchema) {
          schemaHandle = await writeTempOutputSchema(input.outputSchema);
        }

        const args = buildResumeArgs({
          sessionId: input.sessionId,
          sandbox: input.sandbox,
          worktree: input.worktree,
          ephemeral: input.ephemeral,
          skipGitRepoCheck: input.skipGitRepoCheck,
          outputSchemaPath: schemaHandle?.filePath,
          model: input.model,
          reasoningEffort: input.reasoningEffort,
          images: resolvedImages,
        });

        const result = await runProcess(executable, args, {
          cwd: resolvedCwd,
          timeoutMs: input.timeoutSeconds * 1000,
          stdinText: input.prompt,
        });

        const parsed = parseCodexJsonl(result.stdout);
        const structuredResponse = input.outputSchema
          ? extractStructuredJson(parsed.agentMessages, parsed.finalMessage)
          : undefined;
        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'resume',
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            timeoutSeconds: input.timeoutSeconds,
            structuredJsonCheck: input.outputSchema ? (structuredResponse ? 'ok' : 'unparsed') : undefined,
          },
          input.outputFormat,
        );

        return {
          content: [{ type: 'text', text: formatted.text }],
          structuredContent: {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            truncated: result.truncated,
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            threadId: parsed.threadId ?? input.sessionId,
            worktreePath: parsed.worktreePath ?? null,
            structuredResponse: structuredResponse ?? null,
            usage: parsed.usage ?? null,
            warnings: parsed.warnings,
          },
          isError: formatted.isError,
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
    async (input) => {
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

        const { args, stdinPrompt } = buildReviewArgs({
          uncommitted: input.uncommitted,
          base: input.base,
          commit: input.commit,
          prompt: input.prompt,
          title: input.title,
          ephemeral: input.ephemeral,
          skipGitRepoCheck: input.skipGitRepoCheck,
          model: input.model,
          reasoningEffort: input.reasoningEffort,
        });

        releaseSlot = acquireRunSlot();

        const result = await runProcess(executable, args, {
          cwd: resolvedCwd,
          timeoutMs: input.timeoutSeconds * 1000,
          stdinText: stdinPrompt,
        });

        const parsed = parseCodexJsonl(result.stdout);
        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'review',
            sandbox: 'read-only',
            cwd: resolvedCwd,
            worktree: false,
            timeoutSeconds: input.timeoutSeconds,
          },
          input.outputFormat,
        );

        return {
          content: [{ type: 'text', text: formatted.text }],
          structuredContent: {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            truncated: result.truncated,
            sandbox: 'read-only',
            cwd: resolvedCwd,
            threadId: parsed.threadId ?? null,
            usage: parsed.usage ?? null,
            warnings: parsed.warnings,
          },
          isError: formatted.isError,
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
        'Create a disposable detached Git worktree, run Codex (optionally forking a sessionId and/or capturing structured judgment), extract diff/status for Antigravity evaluation, and automatically delete the temporary worktree (unless cleanup=false).',
      inputSchema: codexForkEvalInputSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (input) => {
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
              model: input.model,
              reasoningEffort: input.reasoningEffort,
              images: resolvedImages,
            })
          : buildDelegateArgs({
              cwd: worktree.worktreePath,
              sandbox: input.sandbox,
              worktree: false,
              ephemeral: input.ephemeral,
              skipGitRepoCheck: false,
              outputSchemaPath: schemaHandle?.filePath,
              model: input.model,
              reasoningEffort: input.reasoningEffort,
              profile: input.profile,
              images: resolvedImages,
            });

        const result = await runProcess(executable, args, {
          cwd: worktree.worktreePath,
          timeoutMs: input.timeoutSeconds * 1000,
          stdinText: input.prompt,
        });

        const parsed = parseCodexJsonl(result.stdout);
        const captured = await captureWorktreeChanges(worktree.worktreePath, worktree.baselineSha);
        const judgment = effectiveSchema
          ? extractStructuredJson(parsed.agentMessages, parsed.finalMessage)
          : undefined;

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

        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'fork_eval',
            sandbox: input.sandbox,
            cwd: worktree.worktreePath,
            worktree: true,
            timeoutSeconds: input.timeoutSeconds,
            judgmentStatus: effectiveSchema ? summarizeJudgment(judgment) : undefined,
          },
          input.outputFormat,
        );

        let textOut = formatted.text;
        if (input.outputFormat === 'text') {
          const evalSections: string[] = [formatted.text];
          if (captured.changedFiles.length > 0) {
            evalSections.push(`Changed files (${captured.changedFiles.length}):\n${captured.changedFiles.map((f) => `- ${f}`).join('\n')}`);
          } else {
            evalSections.push('Changed files: (none)');
          }
          if (captured.diffStat) {
            evalSections.push(`Diff stat:\n${captured.diffStat}`);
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

        return {
          content: [{ type: 'text', text: textOut }],
          structuredContent: {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            truncated: result.truncated,
            sandbox: input.sandbox,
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
            usage: parsed.usage ?? null,
            warnings: cleanupWarning ? [...parsed.warnings, cleanupWarning] : parsed.warnings,
          },
          isError: formatted.isError,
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
