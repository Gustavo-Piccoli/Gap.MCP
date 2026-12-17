// Shared SQLite WAL state + worker dispatch primitives for ag-cc-bridge (Node >= 22.5)
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_DIR = process.env.AG_CC_BRIDGE_DIR || path.join(os.homedir(), '.ag-cc-bridge');
export const DB_PATH = path.join(BRIDGE_DIR, 'bridge.db');
export const SIG_PATH = path.join(BRIDGE_DIR, 'notify.sig');
export const LOGS_DIR = path.join(BRIDGE_DIR, 'logs');
export const RUNNER_PATH = path.join(__dirname, 'bridge-worker-run.mjs');

fs.mkdirSync(BRIDGE_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });
if (!fs.existsSync(SIG_PATH)) {
  fs.writeFileSync(SIG_PATH, '0\n', 'utf8');
}

export function openDb() {
  const db = new DatabaseSync(DB_PATH);
  // busy_timeout MUST be set before WAL mode to avoid SQLITE_BUSY race on Windows
  db.exec('PRAGMA busy_timeout = 5000;');
  const row = db.prepare('PRAGMA journal_mode;').get();
  if (!row || String(row.journal_mode).toLowerCase() !== 'wal') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY,
      target TEXT NOT NULL,
      session_id TEXT,
      status TEXT NOT NULL,
      cwd TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      mode TEXT NOT NULL DEFAULT 'auto',
      max_budget_usd REAL,
      timeout_sec INTEGER NOT NULL DEFAULT 300,
      pid INTEGER,
      turns INTEGER NOT NULL DEFAULT 0,
      last_prompt TEXT,
      last_ref TEXT,
      last_summary TEXT,
      question TEXT,
      error TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      last_duration_ms INTEGER NOT NULL DEFAULT 0,
      log_path TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worker_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      worker_id TEXT NOT NULL,
      turn INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      ref TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_we_worker ON worker_events(worker_id, id);
  `);
  return db;
}

export function signalWake() {
  try {
    fs.writeFileSync(SIG_PATH, `${Date.now()}:${process.pid}\n`, 'utf8');
  } catch {}
}

export function sanitizeWorkerId(raw) {
  const clean = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').slice(0, 64);
  if (!clean) throw new Error('worker id is required (use letters, digits, _ or -)');
  return clean;
}

export function startWorkerTurn(db, opts) {
  const id = sanitizeWorkerId(opts.worker);
  const prompt = String(opts.prompt || '').trim();
  if (!prompt) throw new Error('prompt is required');

  const existing = db.prepare('SELECT * FROM workers WHERE id = ?').get(id);
  const now = Date.now();
  const role = opts.role || 'manager';

  if (existing && existing.status === 'RUNNING') {
    // Check if PID is still alive before blocking
    let alive = false;
    if (existing.pid) {
      try { process.kill(existing.pid, 0); alive = true; } catch { alive = false; }
    }
    if (alive) {
      throw new Error(`Worker "${id}" is already RUNNING (pid ${existing.pid}). Wait for it to finish before sending another turn.`);
    }
  }

  const target = (opts.target || existing?.target || '').toLowerCase();
  if (target !== 'claude' && target !== 'antigravity') {
    throw new Error('target must be "claude" or "antigravity"');
  }

  const cwd = opts.cwd ? path.resolve(opts.cwd) : (existing?.cwd || process.cwd());
  if (!fs.existsSync(cwd)) {
    throw new Error(`cwd does not exist: ${cwd}`);
  }

  const model = opts.model !== undefined ? (opts.model || null) : (existing?.model || null);
  const effort = opts.effort !== undefined ? (opts.effort || null) : (existing?.effort || null);
  const mode = opts.mode || existing?.mode || 'auto';
  const maxBudget = opts.max_budget_usd != null ? Number(opts.max_budget_usd) : (existing?.max_budget_usd ?? null);
  const timeoutSec = opts.timeout_sec != null ? Math.min(Math.max(Number(opts.timeout_sec), 15), 1800) : (existing?.timeout_sec || 300);
  const ref = opts.ref ? String(opts.ref) : null;
  const logPath = existing?.log_path || path.join(LOGS_DIR, `${id}.log`);
  const nextTurn = (existing?.turns || 0) + 1;
  // For Claude, pre-assign deterministic UUID on turn 1 so session_id is known immediately
  const sessionId = existing?.session_id || (target === 'claude' ? crypto.randomUUID() : null);

  if (!existing) {
    db.prepare(`
      INSERT INTO workers (
        id, target, session_id, status, cwd, model, effort, mode, max_budget_usd, timeout_sec,
        pid, turns, last_prompt, last_ref, last_summary, question, error, cost_usd, last_duration_ms,
        log_path, created_at, updated_at
      ) VALUES (?, ?, ?, 'RUNNING', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, 0, 0, ?, ?, ?)
    `).run(id, target, sessionId, cwd, model, effort, mode, maxBudget, timeoutSec, nextTurn, prompt, ref, logPath, now, now);
  } else {
    db.prepare(`
      UPDATE workers SET
        target = ?, session_id = ?, status = 'RUNNING', cwd = ?, model = ?, effort = ?, mode = ?,
        max_budget_usd = ?, timeout_sec = ?, pid = NULL, turns = ?, last_prompt = ?, last_ref = ?,
        question = NULL, error = NULL, updated_at = ?
      WHERE id = ?
    `).run(target, sessionId, cwd, model, effort, mode, maxBudget, timeoutSec, nextTurn, prompt, ref, now, id);
  }

  db.prepare(`
    INSERT INTO worker_events (worker_id, turn, role, text, ref, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, nextTurn, role, prompt, ref, now);

  // Spawn detached runner so worker survives MCP host reconnects and works identically from console
  const depth = Number(process.env.AG_CC_BRIDGE_DEPTH || 0) + 1;
  const child = spawn(process.execPath, [RUNNER_PATH, id], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      AG_CC_BRIDGE_DIR: BRIDGE_DIR,
      AG_CC_BRIDGE_DEPTH: String(depth),
    },
  });
  child.unref();

  db.prepare('UPDATE workers SET pid = ?, updated_at = ? WHERE id = ?').run(child.pid ?? null, Date.now(), id);
  signalWake();

  return {
    ok: true,
    worker: id,
    target,
    session_id: sessionId,
    status: 'RUNNING',
    turn: nextTurn,
    pid: child.pid ?? null,
    cwd,
    model,
    effort,
    mode,
    log_path: logPath,
  };
}

export function formatWorkerCompact(w) {
  const out = {
    worker: w.id,
    target: w.target,
    status: w.status,
    turn: w.turns,
    session_id: w.session_id,
    model: w.model,
    mode: w.mode,
    cwd: w.cwd,
    duration_ms: w.last_duration_ms,
    cost_usd: w.cost_usd ? Number(w.cost_usd.toFixed(5)) : 0,
  };
  if (w.status === 'WAITING_HUMAN' && w.question) out.question = w.question;
  if (w.last_summary) out.summary = w.last_summary;
  if (w.error) out.error = w.error;
  if (w.last_ref) out.ref = w.last_ref;
  return out;
}
