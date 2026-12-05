# Changelog

## 0.2.0 - 2026-12-06

- Add `codex_fork_eval` to run Codex in a disposable detached Git worktree (with optional `sessionId` forking via `codex exec fork` and `includeUncommitted`), capture diff + structured judgment, and automatically discard the worktree (`cleanup: true` default).
- Add `codex_cleanup_worktree` to remove retained worktrees (`cleanup: false`) safely via the managed worktree registry.
- Add `outputSchema` support (`--output-schema`) to `codex_delegate`, `codex_resume`, and `codex_fork_eval` (defaulting to a strict judgment schema on `codex_fork_eval`).
- Add bounded in-process concurrency guard (`CODEX_SUBAGENT_MAX_CONCURRENCY`, default `3`, max `6`) and active worktree cap (`4`).
- Add `TERMS.md` and `PRIVACY.md` aligned with OpenAI Codex CLI and Google Antigravity Terms of Service, and update `codex-worker` / `delegate-to-codex` with an Antigravity evaluator rubric (`APPROVE` / `REVISE` / `REJECT`).

## 0.1.0 - 2026-12-05

- Add the `codex_check`, `codex_delegate`, `codex_resume`, and `codex_review` stdio MCP tools.
- Add the `codex-worker` Antigravity subagent for parallel `invoke_subagent` and `run_workflow` orchestration.
- Add the `delegate-to-codex` skill and standalone zero-dependency `codex-delegate.mjs` fallback runner.
- Clamp sandbox downward to `read-only` by default (`workspace-write` only on explicit request, `read-only` always enforced on reviews).
- Parse Codex `--json` JSONL streams to return clean assistant text, `threadId`, usage metrics, and transport warnings.
- Add unit tests, MCP protocol/live smoke tests, GitHub Actions CI, and local plugin installer.
