# Gap.MCP

A collection of lightweight, local-first **Model Context Protocol (MCP)** servers and inter-agent communication tools designed for low token overhead, zero-dependency operation, and resilience behind corporate HTTP proxies.

## Implementations

| Directory | Description | Runtime |
| :--- | :--- | :--- |
| [`ag-cc-bridge/`](./ag-cc-bridge/) | Ultra-lean MCP `stdio` dispatcher enabling **Claude Code** and **Google Antigravity** sessions to spawn, coordinate, resume, and monitor parallel workers across both platforms — backed by SQLite WAL + `fs.watch` and an interactive terminal dashboard. | Node.js `>= 22.5` (zero npm dependencies) |

## Design Principles

- **Proxy-immune local IPC:** Uses MCP `stdio` + SQLite WAL + filesystem wake signals instead of local HTTP servers, avoiding corporate `HTTP_PROXY`/`NO_PROXY`/`::1` issues and open TCP ports.
- **Minimal token footprint:** Exposes tiny, high-signal tool surfaces and encourages pass-by-reference file handoffs (`ref`) rather than dumping large payloads into chat history.
- **Zero-daemon simplicity:** No persistent background service required; state lives outside the repository (e.g., `~/.ag-cc-bridge/`).

## License

[MIT](./LICENSE)
