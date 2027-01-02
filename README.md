# VibeCI — Local-First AI CI/CD & Safe Preview CLI

VibeCI is a local-first CI/CD engine and Safe Preview workbench for developers. It automatically understands your project's architecture, runs builds, tests, and local security checks, starts your real app in an isolated preview environment, runs real Playwright browser checks, connects to your AI coding assistant over MCP, and manages local deployments with rollback memory.

**Zero VibeCI source files are copied into your project.** Install it once as a CLI package or dev tool and run it against any folder on your computer.

---

## Install Without Cloning This Repository

Requires **Node.js 22+** (uses built-in `node:sqlite`) and **Git**. No Docker, Rust toolchain, or mandatory cloud backend required.

### Option 1: Install Globally Once (Recommended — works in any project)
```bash
npm install -g github:Ahd005/Vibe-Coder-CI-CD-Tool
```

Then open any project folder and run:
```bash
cd your-project
vibeci
```
Open **http://127.0.0.1:4177** in your browser.

### Option 2: Install as a Dev Package Inside One Project (`node_modules` only — never adds VibeCI code to your repo)
```bash
cd your-project
npm install -D github:Ahd005/Vibe-Coder-CI-CD-Tool
npx vibeci
```

### Option 3: Run Directly Without Installing Globally
```bash
cd your-project
npx github:Ahd005/Vibe-Coder-CI-CD-Tool
```

---

## CLI Commands

| Command | What It Does |
| :--- | :--- |
| `vibeci` *(or `vibeci start [path]`)* | Starts the local VibeCI dashboard (`http://127.0.0.1:4177`) and connects the current folder (read-only). |
| `vibeci analyse [path]` | Inspects architecture, stack, components, databases, and host runtime readiness without modifying files. |
| `vibeci check [path]` | Runs DAG build/test pipeline, local security scan, Safe Preview, and browser/API checks with honest status reporting (`passed`, `passed_with_gaps`, `failed`). |
| `vibeci preview [path]` | Launches an isolated Safe Preview with a verified `localhost` URL (`Ctrl+C` stops and cleans temporary data). |
| `vibeci security [path]` | Runs secret scanning, static security checks, and ecosystem vulnerability checks (`--offline` disables network calls). |
| `vibeci mcp` | Starts the local stdio MCP server (23 tools) for AI coding assistants. |

Useful flags: `--port 4177`, `--offline` (strict offline mode), `--approve-install`, `--pack ecommerce|crm|booking|education|inventory|erp|saas`.

---

## Connect Your AI Coding Assistant (MCP)

Add VibeCI to Antigravity, Cursor, Claude Code, or Windsurf:

```json
{
  "mcpServers": {
    "vibeci": {
      "command": "vibeci",
      "args": ["mcp"]
    }
  }
}
```
*(If installed as a project devDependency, use `"command": "npx", "args": ["vibeci", "mcp"]`.)*

VibeCI's MCP server exposes 23 tools across read-only project/architecture/error/security inspection and approval-gated proposals (`propose_code_fix`, `propose_workflow_test`, `request_deployment_review`). AI tools never silently edit files or deploy without explicit developer approval.

---

## Core Capabilities & Honest Status Reporting

- **Application-Independent Discovery:** Separates optional Business Domain, Application Architecture (static site, SPA, full-stack, REST/GraphQL API, microservices, workers, CLI), Technology Stack, and Component Topology.
- **Zero False-Green Reporting:** Missing tests (`not_configured`), missing local runtimes (`unavailable`), blocked previews (`blocked`), and incomplete offline vulnerability scans never appear as green `passed` — VibeCI explicitly reports `passed_with_gaps`.
- **Safe Preview Isolation:** Snapshots your working tree into a disposable workspace excluding `.env`, keys, and original databases; uses a strict env allowlist; provisions independent isolated database sessions (fail-closed if any external database lacks verified local test isolation).
- **Safe Local Deployments & Rollback:** Stages artifacts excluding secrets, verifies candidate health through a stable local gateway before switching traffic, preserves the live release if a new deploy fails, and supports SHA-256 verified rollback.
- **Local-First Security:** Loopback-only (`127.0.0.1`) API with Host-header DNS-rebinding defense, token + per-session CSRF verification, OS credential vault (`Windows DPAPI` / `macOS Keychain` / `Linux Secret Service`), and worker-thread SQLite persistence.

---

## Contributing / Local Development

```bash
git clone https://github.com/Ahd005/Vibe-Coder-CI-CD-Tool.git
cd Vibe-Coder-CI-CD-Tool
npm install
npm --prefix ui install
npm run build
npm test
```
