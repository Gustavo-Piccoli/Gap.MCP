# ag-cc-bridge

Ultra-lean, zero-dependency, corporate-proxy-immune **MCP `stdio` dispatcher** that lets **Claude Code** and **Google Antigravity (`agy`)** dispatch, monitor, and resume parallel workers across both platforms — with an optional interactive terminal dashboard for live tracking and human-in-the-loop replies.

## Why `ag-cc-bridge`?

- **100% immune to corporate proxies:** Communicates strictly over MCP `stdio`, local SQLite WAL (`node:sqlite`), and filesystem wake signals (`fs.watch`). No localhost HTTP server, no open ports, and no `NO_PROXY` / IPv6 `::1` pitfalls.
- **Zero npm dependencies:** Built exclusively on Node.js `>= 22.5` standard modules (`node:sqlite`, `node:fs`, `node:child_process`, `node:readline`, `node:crypto`).
- **Tiny token footprint (~594 tokens):** Exposes only **3 MCP tools** (`dispatch_start`, `dispatch_status`, `dispatch_wait`) — roughly **50x smaller** than exposing full tool suites over MCP.
- **True parallel dispatch + session continuity:** Fire multiple Claude Code and/or Antigravity workers simultaneously in the background and wait event-driven (`fs.watch`) without burning LLM polling turns. Reusing a worker ID automatically resumes its `session_id` (`claude --resume`) or `conversation_id` (`agy --conversation`).
- **Human-in-the-loop terminal console (`bridge-console.mjs`):** Watch all dispatched workers side by side with zero LLM token cost, answer `WAITING_HUMAN` questions inline (`reply`), or jump straight into any worker's full interactive session (`open` / `open-app`).
- **Built-in recursion guard:** Tracks `AG_CC_BRIDGE_DEPTH` to prevent runaway nested worker chains (enforcing `Coordinator -> Worker` depth).

## Architecture

```mermaid
flowchart LR
    M["Coordinator (Claude Code or Antigravity)"] <-->|"MCP stdio (3 tools)"| MCP["bridge-mcp.mjs"]
    MCP <-->|"SQLite WAL"| DB[("~/.ag-cc-bridge/bridge.db")]
    MCP -.->|"fs.watch wake"| SIG["~/.ag-cc-bridge/notify.sig"]
    MCP -->|"detached spawn"| RUN["bridge-worker-run.mjs"]
    RUN -->|"stdin -> claude -p --session-id/--resume"| CC["Claude Code Worker"]
    RUN -->|"agy --print=... --conversation"| AG["Antigravity Worker"]
    CON["bridge-console.mjs (Terminal UI)"] <-->|"read/reply/open"| DB
    CON -->|"reply"| RUN
```

Runtime state (`bridge.db`, `notify.sig`, and `logs/*.log`) is stored in `~/.ag-cc-bridge/` by default (configurable via `AG_CC_BRIDGE_DIR`), keeping the repository clean.

## Requirements

- **Node.js `>= 22.5`** (for built-in `node:sqlite`)
- **Claude Code CLI** (`claude`) and/or **Google Antigravity CLI** (`agy`) available in `PATH`

## Installation & Registration

Clone the repository, then register `ag-cc-bridge/bridge-mcp.mjs` in both clients (replace `<PATH_TO_REPO>` with your local clone path):

### 1. Claude Code (user scope)

```bash
claude mcp add -s user ag-cc-bridge -- node "<PATH_TO_REPO>/ag-cc-bridge/bridge-mcp.mjs"
```

### 2. Google Antigravity (`~/.gemini/config/mcp_config.json`)

```json
{
  "mcpServers": {
    "ag-cc-bridge": {
      "command": "node",
      "args": [
        "<PATH_TO_REPO>/ag-cc-bridge/bridge-mcp.mjs"
      ]
    }
  }
}
```

Start a new session (or reload MCP servers) in Claude Code and Antigravity for the 3 tools to become available.

## MCP Tools

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| `dispatch_start` | Start a new worker or resume an existing one by name (runs detached in background for parallelism). | `worker`, `target` (`claude` \| `antigravity`), `prompt`, `cwd`, `ref` (pass-by-reference file), `model`, `effort`, `mode` (`auto` \| `plan` \| `accept-edits`), `max_budget_usd`, `timeout_sec` |
| `dispatch_status` | List recent workers or inspect one worker's status, `session_id`, cost, duration, summary, or `WAITING_HUMAN` question. | `worker` (optional), `limit` |
| `dispatch_wait` | Event-driven wait (`fs.watch`) until `any` or `all` listed workers settle (`DONE`, `WAITING_HUMAN`, or `ERROR`). | `workers` (string[]), `mode` (`all` \| `any`), `wait_ms` (max `55000`) |

### Human-in-the-Loop Protocol (`BLOQUEADO:`)

Workers are instructed to respond starting with `BLOQUEADO: <objective question>` whenever they hit a critical ambiguity requiring human judgment. `bridge-worker-run.mjs` automatically marks the worker as `WAITING_HUMAN`, surfaces the question to both `dispatch_wait` and `bridge-console.mjs`, and lets you answer directly from the terminal without interrupting the main coordinator session.

## Interactive Terminal Console

Launch the optional live dashboard anytime (consumes zero LLM tokens):

```bash
node "<PATH_TO_REPO>/ag-cc-bridge/bridge-console.mjs"
```

Available commands inside `bridge>`:

- `list` (or press Enter) — Display all dispatched workers across Claude Code and Antigravity.
- `logs <worker>` — Print full turn-by-turn history (`manager`, `human`, `worker`, `error`) and log file path.
- `reply <worker> <message>` — Send a direct human answer to resume `<worker>` in place.
- `open <worker>` — Open the worker's full interactive session in a new terminal tab (`claude --resume` or `agy --conversation`).
- `open-app <worker>` — Hand off a Claude Code worker session directly into the Claude Desktop app (`claude --desktop --resume`).
- `help` / `clear` / `quit`

Non-interactive flags are also supported: `--once`, `--logs <worker>`, and `--reply <worker> <message>`.

## Files

- `bridge-core.mjs` — Shared SQLite WAL database layer, concurrency checks, and detached turn launcher.
- `bridge-worker-run.mjs` — Detached single-turn executor wrapping `claude -p` (prompt via `stdin`) and `agy --print=...`.
- `bridge-mcp.mjs` — Minimal MCP JSON-RPC 2.0 `stdio` server exposing the 3 dispatch tools.
- `bridge-console.mjs` — Live interactive terminal dashboard with `fs.watch` event notifications.
