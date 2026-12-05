# Privacy Policy

Last updated: December 6, 2026

Antigravity Codex Subagent is an independent open-source project maintained by IlleJiViN. The project does not operate a hosted service, collect telemetry, create user accounts, or retain prompts, diffs, or model responses on any maintainer-controlled server.

## Local Execution & Two-Provider Data Flow

The plugin runs entirely on your local machine as a stdio MCP server and Antigravity customization bundle:

- **Antigravity (Orchestrator)**: Processes your conversation, tool calls, and returned evaluation summaries under your Google Antigravity configuration, account permissions, and Google's applicable terms and privacy policy.
- **OpenAI Codex CLI (Worker)**: When you invoke a Codex tool (`codex_delegate`, `codex_resume`, `codex_review`, or `codex_fork_eval`), the local `codex` CLI receives the delegated prompt, optional attached images/JSON Schema, and access to the specified workspace or disposable Git worktree. That processing is governed by your local Codex configuration, OpenAI account, and OpenAI's applicable terms and privacy policy.
- **Temporary Worktrees & Schemas**: `codex_fork_eval` creates disposable detached Git worktrees under your OS temp directory (`antigravity-codex-worktrees`) containing tracked repository contents (and optional tracked uncommitted diffs, never `.gitignore`d secret files such as `.env`). By default (`cleanup: true`), disposable worktrees and temporary JSON Schema files are removed immediately after evaluation capture.

The project maintainer does not receive or retain any of this data.

## Secret & Sensitive Data Hygiene

Do not delegate passwords, API keys, OAuth tokens, credentials, regulated data, confidential customer records, or unrelated sensitive files across Antigravity and Codex unless you have independently confirmed that your local configuration and both providers' terms permit it.

Questions or privacy requests may be submitted through:
https://github.com/IlleJiViN/antigravity-codex-subagent/issues
