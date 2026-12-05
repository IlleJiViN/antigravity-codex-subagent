# Security policy

## Trust model

This plugin launches the official OpenAI Codex CLI (`codex`) as a local child process under Antigravity. It does not proxy requests through a third-party server. Codex receives the delegated prompt and runs under the user's existing Codex authentication and local environment.

Because a user's `~/.codex/config.toml` may configure permissive defaults (such as `sandbox_mode = "danger-full-access"` or `approval_policy = "never"`), this plugin explicitly clamps every delegation downward:

- `codex_delegate` defaults to `--sandbox read-only` and only permits `workspace-write` when explicitly requested.
- `codex_resume` explicitly overrides `-c sandbox_mode="read-only"` (or `"workspace-write"` when requested).
- `codex_review` always overrides `-c sandbox_mode="read-only"` and is marked read-only.
- `codex_delegate` and `codex_resume` are marked as potentially destructive (`destructiveHint: true`) for the MCP host.

The server never exposes `--dangerously-bypass-approvals-and-sandbox`, `--dangerously-bypass-hook-trust`, `danger-full-access`, or arbitrary `-c` configuration overrides. Prompts are delivered over `stdin` (`-`) rather than interpolated into shell commands, value flags starting with `-` are rejected, each execution has a bounded timeout (default 900s, max 1800s), and captured stdout/stderr streams are capped at 2 MiB each.

## Supported versions

Only the latest release is supported. Reproduce security issues against the newest release before reporting them.

## Report a vulnerability

Do not open a public issue for a suspected vulnerability. Use GitHub's **Security → Report a vulnerability** flow for this repository. Include the affected version, operating system, Node.js version, Codex CLI version, Antigravity version, reproduction steps, and impact.
