---
name: delegate-to-codex
description: Orchestrate the local OpenAI Codex CLI (`codex`) as a guarded worker subagent from Antigravity. Use when the user asks to delegate work to Codex, run a Codex second opinion or code review, trial-run a fix in a disposable fork worktree for evaluation, continue a Codex session, or fan out parallel Codex workers using Antigravity's orchestrator (`invoke_subagent`, `run_workflow`, or `/swarm`).
---

# Delegate to Codex

Treat OpenAI Codex (`codex`) as a bounded external worker orchestrated by Antigravity. Antigravity owns quick repo lookups, task decomposition, path boundary enforcement, evaluation, independent verification, and the final answer.

## Division of Labor & Prompt Discipline

1. **Keep trivial lookups in Antigravity**: Reading 1-3 known files or doing a fast grep directly in Antigravity avoids unnecessary Codex round trips.
2. **Delegate clear-boundary coding & focused diagnosis to Codex**:
   - State exact goal, target files/modules, forbidden/uneditable files, and exact verification commands.
   - When paths are scoped, pass `allowedPaths` and `forbiddenPaths` on `codex_delegate`, `codex_resume`, or `codex_fork_eval` so the MCP server audits net-delta changes automatically.
   - Include a stop-on-blocker instruction: if requirements are ambiguous or completing the task would require editing forbidden files, stop and report instead of guessing.
   - Prefer direct, minimal fixes over speculative abstractions or redundant tests.

## Optional Runtime Configuration

Optional environment variables in `mcp_config.json` (each overridable per tool call):
- `CODEX_DEFAULT_MODEL`: default model when `model` is omitted.
- `CODEX_DEFAULT_REASONING_EFFORT`: default effort when `reasoningEffort` is omitted.
- `CODEX_AUTH_MODE`: `inherit` (default, passes existing environment unchanged), `subscription` (strips `OPENAI_API_KEY`, `CODEX_API_KEY`, `OPENAI_BASE_URL` and pins `-c model_provider="openai"` to isolate ChatGPT subscription auth from API env vars), or `api-key`.

## Tool Selection

1. **Verify availability first**: Call `codex_check` (or the fallback runner with `--check`).
2. **Read-only analysis or second opinion**: Call `codex_delegate` with `sandbox: "read-only"` (default). Verifies the working tree remains unchanged (`readOnlyViolation === false`). Optionally pass `outputSchema` to enforce a structured JSON response.
3. **Fork-Evaluate-Discard (recommended for speculative patches)**: Call `codex_fork_eval`.
   - Creates a disposable detached Git worktree (never touches the main working tree).
   - Optionally forks an existing Codex session (`sessionId`) via `codex exec fork`, and optionally snapshots tracked uncommitted changes (`includeUncommitted: true`).
   - Attaches a default structured judgment schema (`status: ready_for_review | needs_decision | blocked`, `summary`, `rationale`, `verification`, `risks`, `confidence`) when `structuredJudgment: true` (default).
   - Audits `allowedPaths` / `forbiddenPaths` against `changedFiles`, captures `diffStat` and unified `diff`, then **automatically deletes the temporary worktree** (`cleanup: true` default).
   - Set `cleanup: false` only when Antigravity needs to run tests inside `worktreePath` before calling `codex_cleanup_worktree`.
4. **Authorized direct implementation**: Call `codex_delegate` with `sandbox: "workspace-write"` only when the user explicitly authorized edits in that workspace (pair with `allowedPaths`/`forbiddenPaths` when boundaries exist to capture net-delta `deltaChangedFiles` and `deltaDiffStat`).
5. **Follow-up in the same Codex thread**: Call `codex_resume` with the `threadId` returned by `codex_delegate`, `codex_fork_eval`, or `codex_review` (captures net-delta diff relative to round start even on an already-dirty working tree).
6. **Dedicated code review**: Call `codex_review` (always locked to `read-only`).
   - Note: Codex CLI requires `uncommitted`, `base`, `commit`, and `prompt` to be **mutually exclusive**. Pass at most one (defaults to `uncommitted: true`). To combine custom review instructions with a specific diff or commit, use `codex_delegate` in `read-only` mode instead.

## Antigravity Evaluator Rubric (Evaluate -> Decide / Revise / Discard)

When Codex returns a `codex_fork_eval` or `codex_delegate` result, Antigravity evaluates it explicitly:

- **`APPROVE`**: No `boundaryViolations`, `readOnlyViolation === false`, `judgment.status === "ready_for_review"` (or equivalent), and independent verification passes. Present the verified diff/patch or apply it only if authorized.
- **`REVISE`**: `judgment.status === "needs_decision"` or minor defects remain. Send targeted feedback via `codex_resume(sessionId=threadId)` (or another `codex_fork_eval` with `sessionId`) up to **2 revision rounds** max before escalating to the user.
- **`REJECT`**: Out-of-scope edits (`boundaryViolations`), broken tests, or `blocked` status. Discard the disposable worktree (already automatic when `cleanup: true`) and either re-scope or handle directly.

## Parallel Orchestration & Best-of-N Fork Comparison

When a request splits into independent modules or competing candidate fixes:

- **Subagent fan-out**: Spawn `invoke_subagent` calls with `TypeName: "codex-worker"`, assigning each a distinct `Role` and strictly disjoint `allowedPaths` / `worktree: true` (respecting the server's concurrency limit, default `3`).
- **Dynamic Python workflow (`run_workflow`)**: Fan out `codex_fork_eval` across `codex-worker` subagents to test candidate fixes without touching the main repo, then let Antigravity compare diffs and pick the winner:

```python
phase("Fork & Evaluate")
evals = await parallel(
    candidates,
    lambda c: agent(
        f"Run codex_fork_eval (cleanup=True, structuredJudgment=True) on {WORKSPACES[0]} to evaluate approach: {c}. Return threadId, judgment, and diff summary.",
        schema={"type": "string"},
        role=f"Codex eval: {c}",
        type_name="codex-worker",
    ),
)
```

## Fallback CLI Runner (Without MCP)

If MCP tools are unavailable, write the complete UTF-8 prompt to a temporary file and invoke the zero-dependency bundled runner:

```bash
node ~/.gemini/config/plugins/codex-subagent/skills/delegate-to-codex/scripts/codex-delegate.mjs \
  --action delegate \
  --cwd /abs/path/to/workspace \
  --sandbox read-only \
  --prompt-file /abs/path/to/prompt.txt
```

Delete the temporary prompt file after execution. Use `--action resume --session-id <id>` to continue a thread, or `--action review --uncommitted` (or `--base`, `--commit`, `--prompt-file`) for reviews.

## ToS & Compliance Guardrails

- **Official CLIs only**: Runs unmodified `codex` locally using the user's own authentication; never extract, share, or proxy OAuth/API tokens.
- **User-initiated & bounded**: Keep delegations finite, scoped, and human-initiated. Do not build unattended background task queues or high-volume autonomous loops against consumer subscriptions (use official API-key billing for heavy batch automation).
- **Sandbox & anti-recursion**: Keep `read-only` as default for `codex_delegate`/`codex_resume`, use `codex_fork_eval` for speculative edits, and never instruct Codex to invoke `agy` (`CODEX_SUBAGENT_ACTIVE=1` blocks nested calls).
- **Cross-provider secret hygiene**: Do not send passwords, API keys, credentials, or unrelated private files across Antigravity and Codex without explicit user authorization.
