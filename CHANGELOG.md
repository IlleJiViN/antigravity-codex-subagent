# Changelog

## 0.1.0 - 2026-12-05

- Add the `codex_check`, `codex_delegate`, `codex_resume`, and `codex_review` stdio MCP tools.
- Add the `codex-worker` Antigravity subagent for parallel `invoke_subagent` and `run_workflow` orchestration.
- Add the `delegate-to-codex` skill and standalone zero-dependency `codex-delegate.mjs` fallback runner.
- Clamp sandbox downward to `read-only` by default (`workspace-write` only on explicit request, `read-only` always enforced on reviews).
- Parse Codex `--json` JSONL streams to return clean assistant text, `threadId`, usage metrics, and transport warnings.
- Add unit tests, MCP protocol/live smoke tests, GitHub Actions CI, and local plugin installer.
