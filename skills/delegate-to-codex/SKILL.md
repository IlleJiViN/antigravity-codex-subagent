---
name: delegate-to-codex
description: Orchestrate the local OpenAI Codex CLI (`codex`) as a guarded worker subagent from Antigravity. Use when the user asks to delegate work to Codex, run a Codex second opinion or code review, continue a Codex session, or fan out parallel Codex workers using Antigravity's orchestrator (`invoke_subagent`, `run_workflow`, or `/swarm`).
---

# Delegate to Codex

Treat OpenAI Codex (`codex`) as a bounded external worker orchestrated by Antigravity. Antigravity owns task decomposition, conflict isolation, independent verification, and the final answer.

## Tool Selection

1. **Verify availability first**: Call `codex_check` (or the fallback runner with `--check`).
2. **Read-only analysis or second opinion**: Call `codex_delegate` with `sandbox: "read-only"` (default).
3. **Authorized implementation**: Call `codex_delegate` with `sandbox: "workspace-write"` only when the user explicitly authorized edits in that workspace.
4. **Follow-up in the same Codex thread**: Call `codex_resume` with the `threadId` returned by `codex_delegate` or `codex_review`.
5. **Dedicated code review**: Call `codex_review` (always locked to `read-only`).
   - Note: Codex CLI requires `uncommitted`, `base`, `commit`, and `prompt` to be **mutually exclusive**. Pass at most one (defaults to `uncommitted: true`). To combine custom review instructions with a specific diff or commit, use `codex_delegate` in `read-only` mode instead.

## Parallel Orchestration in Antigravity

When a request splits into independent modules, files, or review angles:

- **Subagent fan-out**: Spawn multiple `invoke_subagent` calls with `TypeName: "codex-worker"`, assigning each a distinct `Role` and strictly disjoint scope.
- **Dynamic Python workflow (`run_workflow`)**: Fan out with `type_name="codex-worker"` so each worker inherits the Codex MCP tools:

```python
phase("Codex Audit")
results = await parallel(
    targets,
    lambda t: agent(
        f"Run codex_delegate in read-only mode on {t} inside {WORKSPACES[0]} and report concrete issues.",
        schema={"type": "string"},
        role=f"Codex worker: {t}",
        type_name="codex-worker",
    ),
)
```

- **Concurrent edit isolation**: When multiple workers must modify files, set `worktree: true` on `codex_delegate` (inside a Git repo) or assign strictly disjoint paths, then inspect diffs and run tests before integrating.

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

## Guardrails

- Never weaken sandbox policies or pass bypass flags; `read-only` is always the default.
- Never instruct Codex to invoke `agy` or launch Antigravity recursively.
- Do not send secrets, credentials, or unrelated private files without explicit user intent.
- Always verify Codex outputs, diffs, and test results independently before reporting them as verified fact.
