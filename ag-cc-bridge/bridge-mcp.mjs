#!/usr/bin/env node
// ag-cc-bridge v1.0: Ultra-lean, proxy-immune MCP stdio dispatcher for parallel Claude Code & Antigravity workers
// Exposes ONLY 3 tools: dispatch_start, dispatch_status, dispatch_wait (~480 tokens schema)

import fs from 'node:fs';
import readline from 'node:readline';
import {
  SIG_PATH,
  formatWorkerCompact,
  openDb,
  sanitizeWorkerId,
  startWorkerTurn,
} from './bridge-core.mjs';

const db = openDb();
const DEPTH = Number(process.env.AG_CC_BRIDGE_DEPTH || 0);

const TOOLS = [
  {
    name: 'dispatch_start',
    description: 'Start a new worker or resume an existing worker by name (Claude Code or Antigravity). Runs asynchronously in background for parallel execution. Put large context in a file and pass path in ref.',
    inputSchema: {
      type: 'object',
      properties: {
        worker: { type: 'string', description: 'Unique readable worker ID (e.g. etapa-1-api, debatedor-a). Reusing an ID resumes its session.' },
        target: { type: 'string', enum: ['claude', 'antigravity'], description: 'Required for new worker; optional when resuming.' },
        prompt: { type: 'string', description: 'Task or follow-up instruction for the worker.' },
        cwd: { type: 'string', description: 'Working directory / repo path (optional, inherits existing or current cwd).' },
        ref: { type: 'string', description: 'Optional file path for large inputs/specs/debates (pass-by-reference).' },
        model: { type: 'string', description: 'Optional model (Claude: haiku/sonnet/opus; Antigravity: gemini-4-hydrogen-low/high, gemini-4-neon-high, etc.).' },
        effort: { type: 'string', description: 'Optional reasoning effort (low/medium/high; xhigh/max on Antigravity).' },
        mode: { type: 'string', enum: ['auto', 'plan', 'accept-edits'], description: 'Execution permission mode (default: auto).' },
        max_budget_usd: { type: 'number', description: 'Optional USD cap (Claude workers).' },
        timeout_sec: { type: 'integer', description: 'Turn timeout in seconds (default 300, max 1800).' },
      },
      required: ['worker', 'prompt'],
    },
  },
  {
    name: 'dispatch_status',
    description: 'List dispatched workers or inspect a single worker status, summary, question (WAITING_HUMAN), cost and session_id.',
    inputSchema: {
      type: 'object',
      properties: {
        worker: { type: 'string', description: 'Optional specific worker ID; omit to list recent workers.' },
        limit: { type: 'integer', description: 'Max workers to list (default 20).' },
      },
    },
  },
  {
    name: 'dispatch_wait',
    description: 'Wait event-driven (zero polling tokens) until any or all specified workers finish (DONE, WAITING_HUMAN or ERROR).',
    inputSchema: {
      type: 'object',
      properties: {
        workers: { type: 'array', items: { type: 'string' }, description: 'Worker IDs to wait for.' },
        mode: { type: 'string', enum: ['all', 'any'], description: 'Wait for all workers or first finished (default: all).' },
        wait_ms: { type: 'integer', description: 'Max wait time in ms (default 30000, max 55000).' },
      },
      required: ['workers'],
    },
  },
];

function getWorkersSnapshot(ids) {
  const stmt = db.prepare('SELECT * FROM workers WHERE id = ?');
  return ids.map((raw) => {
    const id = sanitizeWorkerId(raw);
    const w = stmt.get(id);
    if (!w) return { worker: id, status: 'NOT_FOUND' };
    return formatWorkerCompact(w);
  });
}

function isSettled(list, mode) {
  const doneStates = new Set(['DONE', 'WAITING_HUMAN', 'ERROR', 'NOT_FOUND']);
  if (mode === 'any') return list.some((w) => doneStates.has(w.status));
  return list.every((w) => doneStates.has(w.status));
}

function waitForWorkers(ids, mode, waitMs) {
  const initial = getWorkersSnapshot(ids);
  if (isSettled(initial, mode) || waitMs <= 0) {
    return Promise.resolve({ settled: isSettled(initial, mode), workers: initial });
  }
  const capped = Math.min(Math.max(waitMs, 0), 55000);
  return new Promise((resolve) => {
    let done = false;
    let watcher = null;
    let timer = null;
    let fallback = null;

    const finish = (list) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (fallback) clearInterval(fallback);
      if (watcher) { try { watcher.close(); } catch {} }
      resolve({ settled: isSettled(list, mode), workers: list });
    };

    const check = () => {
      const snap = getWorkersSnapshot(ids);
      if (isSettled(snap, mode)) finish(snap);
    };

    try {
      watcher = fs.watch(SIG_PATH, { persistent: false }, () => check());
      watcher.on('error', () => {});
    } catch {}
    fallback = setInterval(check, 500);
    timer = setTimeout(() => finish(getWorkersSnapshot(ids)), capped);
    check();
  });
}

async function handleToolCall(name, args = {}) {
  if (name === 'dispatch_start') {
    if (DEPTH >= 2) {
      throw new Error('Nested dispatch blocked (max hierarchy depth 2 reached: Coordinator -> Worker).');
    }
    return startWorkerTurn(db, { ...args, role: 'manager' });
  }

  if (name === 'dispatch_status') {
    if (args.worker) {
      const id = sanitizeWorkerId(args.worker);
      const w = db.prepare('SELECT * FROM workers WHERE id = ?').get(id);
      if (!w) return { found: false, worker: id };
      return { found: true, ...formatWorkerCompact(w), log_path: w.log_path };
    }
    const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 50) : 20;
    const rows = db.prepare('SELECT * FROM workers ORDER BY updated_at DESC LIMIT ?').all(limit);
    return { count: rows.length, workers: rows.map(formatWorkerCompact) };
  }

  if (name === 'dispatch_wait') {
    const ids = Array.isArray(args.workers) ? args.workers : [];
    if (ids.length === 0) throw new Error('workers array is required');
    const mode = args.mode === 'any' ? 'any' : 'all';
    const waitMs = Number.isFinite(args.wait_ms) ? Number(args.wait_ms) : 30000;
    return await waitForWorkers(ids, mode, waitMs);
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch (e) {
    sendJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${e.message}` } });
    return;
  }
  if (req.id === undefined || req.id === null) return;

  try {
    switch (req.method) {
      case 'initialize':
        sendJson({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: req.params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'ag-cc-bridge', version: '1.0.0' },
          },
        });
        break;
      case 'ping':
        sendJson({ jsonrpc: '2.0', id: req.id, result: {} });
        break;
      case 'tools/list':
        sendJson({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
        break;
      case 'tools/call': {
        const data = await handleToolCall(req.params?.name, req.params?.arguments);
        sendJson({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(data) }] } });
        break;
      }
      default:
        sendJson({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } });
    }
  } catch (e) {
    if (req.method === 'tools/call') {
      sendJson({
        jsonrpc: '2.0',
        id: req.id,
        result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: e.message }) }] },
      });
    } else {
      sendJson({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: e.message } });
    }
  }
});

function cleanup() {
  try { db.close(); } catch {}
  process.exit(0);
}
rl.on('close', cleanup);
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
