# VibeCI — Local-First AI CI/CD Platform for Vibe-Code Developers

VibeCI acts as your personal local DevOps engineer: connect any local project folder or GitHub repo, automatically detect its stack with zero YAML, run real build/test/security checks, preview your real frontend + backend against an isolated test SQLite database, share structured errors with your AI coding assistant over MCP, approve deployments explicitly, and roll back safely using persistent local SQLite deployment memory.

## Quick Start (Windows / macOS / Linux)

Requires only **Node.js 22+** (uses built-in `node:sqlite`) and **Git**. No Docker, Rust toolchain, or cloud backend required.

```bash
npm install
npm --prefix ui install
npm run build
npm start
```

Open **http://127.0.0.1:4177** in your browser.

## Core Workflow
`Connect Project → Analyse → Build & Test → Live Preview (Isolated DB) → AI Diagnose & Fix → Review & Approve → Deploy → Rollback Memory`

## Connecting Your AI Coding Assistant (MCP)

Add VibeCI's local stdio MCP server to Antigravity, Cursor, Claude Code, or Windsurf:

```json
{
  "mcpServers": {
    "vibeci": {
      "command": "node",
      "args": ["C:/Users/sathi/OneDrive/Desktop/Vibe-Coder-Friendly-CICD-Tool/server/dist/mcp/mcpServer.js"]
    }
  }
}
```

### Safe MCP Tools Exposed
- `inspect_project` / `analyse_project`
- `run_build` / `run_tests`
- `inspect_application`
- `get_error_report`
- `propose_code_fix` *(creates a pending proposal — never edits files until you approve in the dashboard)*
- `validate_code_changes`
- `get_deployment_preview` / `get_deployment_history`
- `request_deployment_approval` *(never deploys without explicit developer approval)*

## Security Boundaries
- **Local-only:** HTTP API binds strictly to `127.0.0.1` with a locally generated auth token (`.vibeci/vault/api.token` inside this project folder).
- **Filesystem sandbox:** Canonical `realpath` validation prevents path traversal and symlink escapes.
- **No auto-execution:** Opening or cloning a repository never executes repo scripts or Git hooks (`core.hooksPath=NUL`).
- **Secret protection:** API keys are encrypted at rest (AES-256-GCM) and secrets are automatically redacted from logs, SSE streams, API responses, and exported HTML/JSON/Markdown reports.
- **Safe rollbacks:** Artifact snapshots are SHA-256 verified before restoring. Database migration rollback is strictly separated and requires explicit developer acknowledgement.

## Running Automated End-to-End Acceptance Tests (Tests 1–13)
```bash
npm test
```
