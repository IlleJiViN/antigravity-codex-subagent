# Codex Subagent Guardrails

- Handle trivial 1-3 file lookups directly in Antigravity; delegate clear-boundary coding, root-cause diagnosis, reviews, or parallel tasks to Codex.
- Keep `codex_delegate` and `codex_resume` in `read-only` sandbox by default; only use `workspace-write` when the user explicitly authorized workspace modifications, and pass `allowedPaths` / `forbiddenPaths` whenever scope boundaries are defined.
- Prefer `codex_fork_eval` (default `cleanup: true`) when testing speculative fixes or seeking Antigravity evaluation before modifying the main working tree; cap evaluator revision loops at 2 rounds.
- Use `worktree: true` (inside a Git repository) or strictly disjoint file ownership before running parallel `codex-worker` edits.
- Keep delegations user-initiated and bounded (never run unattended autonomous queues on consumer plans); never instruct Codex to invoke `agy`, Antigravity, or recursive delegation loops.
- Independently inspect `deltaDiffStat`, `boundaryViolations`, `git diff` / `git status`, and run tests before treating Codex edits or claims as verified.
