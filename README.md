# Codex Subagent for Antigravity

[![CI](https://github.com/IlleJiViN/antigravity-codex-subagent/actions/workflows/ci.yml/badge.svg)](https://github.com/IlleJiViN/antigravity-codex-subagent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Use your locally authenticated OpenAI Codex CLI (`codex`) as a guarded worker subagent orchestrated by Google Antigravity (`agy` CLI, Antigravity IDE, or Antigravity 2.0). Antigravity remains the orchestrator — partitioning work, fanning out parallel workers (`invoke_subagent`, `run_workflow`, `/swarm`), evaluating disposable worktree trials, verifying diffs/tests, and synthesizing the final answer.

This project is the architectural inverse of [codex-antigravity-subagent](https://github.com/IlleJiViN/codex-antigravity-subagent).

> [!IMPORTANT]
> This is an independent community project. It is not affiliated with, endorsed by, or sponsored by Google, Antigravity, or OpenAI.

## What it adds

- **MCP tools (`mcp_config.json`)**:
  - `codex_check`: verifies that `codex` is installed, authenticated, and reports active runtime defaults (`CODEX_DEFAULT_MODEL`, `CODEX_DEFAULT_REASONING_EFFORT`, `CODEX_AUTH_MODE`).
  - `codex_delegate`: runs one bounded task via `codex exec` (defaults to `read-only`; supports `workspace-write`, `--worktree`, `outputSchema`, optional `allowedPaths` / `forbiddenPaths` boundary auditing, and zero-commit net-delta diffs).
  - `codex_resume`: continues an existing Codex thread by `sessionId` (`threadId`) via `codex exec resume` while clamping `sandbox_mode` (supports `outputSchema`, `allowedPaths` / `forbiddenPaths`, and per-turn net-delta diffs).
  - `codex_review`: runs a read-only `codex exec review` against uncommitted changes, a base branch, a commit SHA, or custom prompt instructions.
  - `codex_fork_eval`: creates a **disposable detached Git worktree** (optionally forking an existing `sessionId` via `codex exec fork` and snapshotting tracked uncommitted changes via `includeUncommitted`), runs Codex with a default structured judgment schema, audits optional `allowedPaths` / `forbiddenPaths`, captures `changedFiles` / `diffStat` / unified `diff` for Antigravity evaluation, and **automatically deletes the temporary worktree** (`cleanup: true` default).
  - `codex_cleanup_worktree`: removes one or all worktrees retained when `codex_fork_eval` is called with `cleanup: false`.
- **Custom Subagent (`agents/codex-worker.md`)**: `codex-worker` with `inheritMcp: true` for parallel fan-out via Antigravity's `invoke_subagent` or `run_workflow`.
- **Skill & Fallback Runner (`skills/delegate-to-codex/`)**: teaches Antigravity the Evaluator Rubric (`APPROVE` / `REVISE` / `REJECT`), Fork-Evaluate-Discard workflow, and provides the zero-dependency `scripts/codex-delegate.mjs` fallback CLI runner.
- **Always-on Safety Rule (`rules/AGENTS.md`)**: enforces `read-only` defaults, disposable worktree evaluation for speculative edits, revision caps, bounded user-initiated usage, and anti-recursion.

## Requirements

- Google Antigravity (App, IDE, or CLI)
- Node.js 20 or newer
- OpenAI Codex CLI (`codex`), installed and authenticated (`codex login`)

Verify prerequisites:

```bash
node --version
codex --version
codex login status
```

## Install into Antigravity

Clone this repository and install the runtime plugin bundle into `~/.gemini/config/plugins/codex-subagent`:

```bash
git clone https://github.com/IlleJiViN/antigravity-codex-subagent.git
cd antigravity-codex-subagent
./scripts/install.sh
```

For local plugin development using a symlink instead of copying files:

```bash
./scripts/install.sh --symlink
```

Antigravity automatically discovers plugins under `~/.gemini/config/plugins/`. Start a new turn or session and manage it from Antigravity's Customizations page (`codex-subagent`).

## Usage Examples

### Direct second opinion or research (read-only)

```text
Use delegate-to-codex to ask Codex for a read-only second opinion on the race condition in src/worker.ts.
```

### Ephemeral Fork-Evaluate-Discard trial

```text
Use codex_fork_eval to have Codex implement and test a candidate fix in an isolated temporary worktree, return its structured judgment and diff for your evaluation, and discard the worktree afterward.
```

### Code review

```text
Use codex_review to inspect uncommitted changes in this repository and report bugs or missing edge cases.
```

### Parallel orchestration with `codex-worker`

```text
Spawn codex-worker subagents in parallel across auth/, billing/, and worker/ (or run a run_workflow fan-out) to audit each module independently, then verify and summarize the findings.
```

## Sandbox, Security & Provider ToS Compliance

Even if your `~/.codex/config.toml` specifies permissive defaults (for example `sandbox_mode = "danger-full-access"`), this plugin explicitly clamps every delegated call downward:

| Tool | Default sandbox | Allowed sandboxes | Main repo modified? |
| --- | --- | --- | --- |
| `codex_delegate` | `read-only` | `read-only`, `workspace-write` | Only in `workspace-write` (unless `worktree: true`) |
| `codex_resume` | `read-only` | `read-only`, `workspace-write` | Only in `workspace-write` (unless `worktree: true`) |
| `codex_review` | `read-only` | `read-only` (locked) | No |
| `codex_fork_eval` | `workspace-write` (in temp worktree) | `read-only`, `workspace-write` | **No** (runs in disposable detached worktree) |

- **Official CLIs & no credential proxying**: Spawns unmodified `codex` locally under your existing login; never reads, stores, or proxies OpenAI or Google OAuth tokens. Setting `CODEX_AUTH_MODE=subscription` optionally strips `OPENAI_API_KEY`, `CODEX_API_KEY`, and `OPENAI_BASE_URL` and pins `-c model_provider="openai"` so ChatGPT subscription auth stays isolated from API key env vars (default is `inherit`).
- **Read-only tripwire, path boundary auditing & anti-recursion**: `read-only` Git runs verify working-tree status before and after execution (`readOnlyViolation`), `workspace-write` and `codex_fork_eval` runs audit optional `allowedPaths` / `forbiddenPaths` against net-delta changes, `CODEX_SUBAGENT_ACTIVE=1` blocks nested self-invocation, and timeouts terminate the detached POSIX process group. When MCP callers supply `_meta.progressToken`, `notifications/progress` updates stream incrementally from Codex JSONL events.
- **Bounded, user-initiated invocations**: Concurrent Codex runs are capped in-process (`CODEX_SUBAGENT_MAX_CONCURRENCY`, default `3`, range `1..6`) and active managed worktrees are capped at `4`. Do not use this plugin for unattended task farms or high-volume autonomous loops against consumer subscriptions; use official API billing for heavy automated pipelines.
- **Hardened CLI arguments**: Prompts travel over `stdin` (`-`), dangerous bypass flags (`--dangerously-bypass-approvals-and-sandbox`, `--dangerously-bypass-hook-trust`, `--trust`, `danger-full-access`) and arbitrary `-c` overrides are never exposed, timeouts are finite (`900s` default, `1800s` max), stdout/stderr are capped at `2 MiB` each, and captured diffs are capped at `256 KiB`.

See [SECURITY.md](SECURITY.md), [TERMS.md](TERMS.md), and [PRIVACY.md](PRIVACY.md) for full details.

## Development

```bash
cd mcp
npm install
npm run check
npm run build
npm run test:unit
npm run test:protocol
npm test
```

`npm test` performs an end-to-end stdio MCP round trip invoking your locally authenticated `codex` CLI (`codex_check`, `codex_delegate`, `codex_resume`, and `codex_fork_eval`). CI runs `npm run check`, `npm run test:unit`, and `npm run test:protocol` without requiring Codex credentials.
