# Security policy

## Trust model

This plugin launches the official, unmodified OpenAI Codex CLI (`codex`) as a local child process under Google Antigravity. It does not proxy requests through a third-party server, and it never reads, extracts, or transmits OpenAI or Google OAuth credentials. Codex receives only the delegated prompt and operates under the user's existing local authentication and configuration.

Because a user's `~/.codex/config.toml` may configure permissive defaults (such as `sandbox_mode = "danger-full-access"` or `approval_policy = "never"`), this plugin explicitly clamps every delegation downward:

- `codex_delegate` defaults to `--sandbox read-only` and only permits `workspace-write` when explicitly requested.
- `codex_resume` explicitly overrides `-c sandbox_mode="read-only"` (or `"workspace-write"` when requested).
- `codex_review` always overrides `-c sandbox_mode="read-only"` and is marked read-only.
- `codex_fork_eval` isolates trial edits inside a disposable detached Git worktree under a restricted temp directory (`0700`) and deletes it automatically (`cleanup: true` by default) after capturing the diff and structured judgment. Tracked uncommitted diffs can be snapshotted optionally (`includeUncommitted: true`) without copying `.gitignore`d files (such as `.env`).
- `codex_cleanup_worktree` removes only worktrees registered in the server's active managed registry (never arbitrary paths).
- `codex_delegate`, `codex_resume`, and `codex_cleanup_worktree` are marked with `destructiveHint: true` for the MCP host.

The server never exposes `--dangerously-bypass-approvals-and-sandbox`, `--dangerously-bypass-hook-trust`, `--trust`, `danger-full-access`, or arbitrary `-c` configuration overrides. Prompts are delivered over `stdin` (`-`), value flags starting with `-` are rejected, concurrent Codex runs are bounded (default `3`, configurable via `CODEX_SUBAGENT_MAX_CONCURRENCY` in `1..6`, active worktrees capped at `4`), each execution has a finite timeout (default `900s`, max `1800s`), captured stdout/stderr streams are capped at `2 MiB`, and captured fork diffs are capped at `256 KiB`.

## Supported versions

Only the latest release is supported. Reproduce security issues against the newest release before reporting them.

## Report a vulnerability

Do not open a public issue for a suspected vulnerability. Use GitHub's **Security → Report a vulnerability** flow for this repository. Include the affected version, operating system, Node.js version, Codex CLI version, Antigravity version, reproduction steps, and impact.
