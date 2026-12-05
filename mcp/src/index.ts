import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import {
  buildDelegateArgs,
  buildResumeArgs,
  buildReviewArgs,
  findCodex,
  formatToolOutput,
  parseCodexJsonl,
  runProcess,
} from './codex.js';
import {
  VERSION,
  assertExistingDirectory,
  assertReadableFile,
  codexCheckInputSchema,
  codexDelegateInputSchema,
  codexResumeInputSchema,
  codexReviewInputSchema,
  isInsideGitRepo,
} from './validation.js';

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
        'Use codex_check before first delegation. Default codex_delegate and codex_resume to read-only sandbox; use workspace-write only when explicitly authorized. Use codex_review for read-only diff/commit reviews. Independently verify Codex outputs and workspace changes.',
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

        const args = buildDelegateArgs({
          cwd: resolvedCwd,
          sandbox: input.sandbox,
          worktree: input.worktree,
          ephemeral: input.ephemeral,
          skipGitRepoCheck: input.skipGitRepoCheck,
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
        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'delegate',
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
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
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            threadId: parsed.threadId ?? null,
            worktreePath: parsed.worktreePath ?? null,
            usage: parsed.usage ?? null,
            warnings: parsed.warnings,
          },
          isError: formatted.isError,
        };
      } catch (error) {
        return errorResult(
          `Codex delegation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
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

      try {
        const resolvedCwd = await assertExistingDirectory(input.cwd, 'Workspace');
        if (input.worktree && !(await isInsideGitRepo(resolvedCwd))) {
          return errorResult(`worktree=true requires a Git repository, but none was found at or above: ${resolvedCwd}`);
        }

        const resolvedImages = input.images
          ? await Promise.all(input.images.map((img) => assertReadableFile(img, 'Image')))
          : undefined;

        const args = buildResumeArgs({
          sessionId: input.sessionId,
          sandbox: input.sandbox,
          worktree: input.worktree,
          ephemeral: input.ephemeral,
          skipGitRepoCheck: input.skipGitRepoCheck,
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
        const formatted = formatToolOutput(
          result,
          parsed,
          {
            action: 'resume',
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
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
            sandbox: input.sandbox,
            cwd: resolvedCwd,
            worktree: input.worktree,
            threadId: parsed.threadId ?? input.sessionId,
            worktreePath: parsed.worktreePath ?? null,
            usage: parsed.usage ?? null,
            warnings: parsed.warnings,
          },
          isError: formatted.isError,
        };
      } catch (error) {
        return errorResult(
          `Codex resume failed: ${error instanceof Error ? error.message : String(error)}`,
        );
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
      }
    },
  );

  return server;
}

void serveStdio(createServer);
console.error(`codex-subagent MCP server ${VERSION} running on stdio`);
