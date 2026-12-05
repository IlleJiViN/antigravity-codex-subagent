# Codex Subagent for Antigravity

[![CI](https://github.com/IlleJiViN/antigravity-codex-subagent/actions/workflows/ci.yml/badge.svg)](https://github.com/IlleJiViN/antigravity-codex-subagent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Use your locally authenticated OpenAI Codex CLI (`codex`) as a guarded worker subagent orchestrated by Google Antigravity (`agy` CLI, Antigravity IDE, or Antigravity 2.0). Antigravity remains the orchestrator — partitioning work, fanning out parallel workers (`invoke_subagent`, `run_workflow`, `/swarm`), verifying diffs/tests, and synthesizing the final answer.

This project is the architectural inverse of [codex-antigravity-subagent](https://github.com/IlleJiViN/codex-antigravity-subagent).

> [!IMPORTANT]
> This is an independent community project. It is not affiliated with or endorsed by Google, Antigravity, or OpenAI.

## What it adds

- **MCP tools (`mcp_config.json`)**:
  - `codex_check`: verifies that `codex` is installed and authenticated.
  - `codex_delegate`: runs one bounded task via `codex exec` (defaults to `read-only`; supports `workspace-write` and `--worktree` isolation).
  - `codex_resume`: continues an existing Codex thread by `sessionId` (`threadId`) via `codex exec resume` while clamping `sandbox_mode`.
  - `codex_review`: runs a read-only `codex exec review` against uncommitted changes, a base branch, a commit SHA, or custom prompt instructions.
- **Custom Subagent (`agents/codex-worker.md`)**: `codex-worker` with `inheritMcp: true` for parallel fan-out via Antigravity's `invoke_subagent` or `run_workflow`.
- **Skill & Fallback Runner (`skills/delegate-to-codex/`)**: teaches Antigravity when and how to orchestrate Codex safely, plus a zero-dependency `scripts/codex-delegate.mjs` fallback CLI runner.
- **Always-on Safety Rule (`rules/AGENTS.md`)**: enforces `read-only` defaults, explicit authorization for writes, independent verification, and anti-recursion.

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

### Code review

```text
Use codex_review to inspect uncommitted changes in this repository and report bugs or missing edge cases.
```

### Parallel orchestration with `codex-worker`

```text
Spawn codex-worker subagents in parallel across auth/, billing/, and worker/ (or run a run_workflow fan-out) to audit each module independently, then verify and summarize the findings.
```

For parallel edits, instruct Antigravity to pass `worktree: true` (inside a Git repository) or assign strictly disjoint files.

## Sandbox & Security Model

Even if your `~/.codex/config.toml` specifies permissive defaults (for example `sandbox_mode = "danger-full-access"`), this plugin explicitly clamps every delegated call downward:

| Tool | Default sandbox | Allowed sandboxes | Can modify files? |
| --- | --- | --- | --- |
| `codex_delegate` | `read-only` | `read-only`, `workspace-write` | Only in `workspace-write` |
| `codex_resume` | `read-only` | `read-only`, `workspace-write` | Only in `workspace-write` |
| `codex_review` | `read-only` | `read-only` (locked) | No |

- Prompts are passed over `stdin` (`-`) rather than command-line interpolation.
- Dangerous bypass flags (`--dangerously-bypass-approvals-and-sandbox`, `--dangerously-bypass-hook-trust`, `danger-full-access`) and arbitrary `-c` overrides are never exposed.
- Executions have a finite timeout (default `900s`, max `1800s`) and cap stdout/stderr at `2 MiB` each.

See [SECURITY.md](SECURITY.md) for details.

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

`npm test` performs an end-to-end stdio MCP round trip invoking your locally authenticated `codex` CLI in `read-only` mode (`codex_check`, `codex_delegate`, and `codex_resume`). CI runs `npm run check`, `npm run test:unit`, and `npm run test:protocol` without requiring Codex credentials.
