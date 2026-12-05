# Codex Subagent Guardrails

- Keep `codex_delegate` and `codex_resume` in `read-only` sandbox by default; only use `workspace-write` when the user explicitly authorized workspace modifications.
- Use `worktree: true` (inside a Git repository) or strictly disjoint file ownership before running parallel `codex-worker` edits.
- Never instruct Codex to invoke `agy`, Antigravity, or recursive delegation loops.
- Independently inspect `git diff` / `git status` and run tests before treating Codex edits or claims as verified.
