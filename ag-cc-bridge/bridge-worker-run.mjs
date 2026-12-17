#!/usr/bin/env node
// Detached single-turn worker executor for Claude Code and Google Antigravity
// Invoked by both bridge-mcp.mjs (dispatch_start) and bridge-console.mjs (reply)

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, signalWake } from './bridge-core.mjs';

const workerId = process.argv[2];
if (!workerId) process.exit(1);

const db = openDb();
const w = db.prepare('SELECT * FROM workers WHERE id = ?').get(workerId);
if (!w) {
  db.close();
  process.exit(1);
}

function appendLog(line) {
  try {
    fs.appendFileSync(w.log_path, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch {}
}

function buildEffectivePrompt(worker) {
  const parts = [];
  if (worker.turns === 1) {
    parts.push(
      '[Instrucao de protocolo: seja objetivo e conciso na resposta final. Se precisar produzir conteudo extenso, salve em arquivo e informe o caminho. Se encontrar ambiguidade critica que exija decisao humana, interrompa e responda iniciando exatamente com "BLOQUEADO: <pergunta objetiva>".]'
    );
  }
  if (worker.last_ref) {
    parts.push(`[Arquivo de referencia: ${worker.last_ref}]`);
  }
  parts.push(worker.last_prompt);
  return parts.join('\n\n');
}

function mapClaudePermissionMode(mode) {
  switch (String(mode || 'auto').toLowerCase()) {
    case 'plan': return 'plan';
    case 'accept-edits':
    case 'acceptedits': return 'acceptEdits';
    case 'bypass':
    case 'bypasspermissions': return 'bypassPermissions';
    case 'dontask': return 'dontAsk';
    default: return 'auto';
  }
}

function mapAgyMode(mode) {
  switch (String(mode || 'auto').toLowerCase()) {
    case 'plan': return 'plan';
    case 'accept-edits':
    case 'acceptedits': return 'accept-edits';
    default: return 'auto';
  }
}

function runProcess(cmd, args, cwd, stdinText, timeoutSec) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const proc = spawn(cmd, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: process.env,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      appendLog(`TIMEOUT after ${timeoutSec}s — killing child pid ${proc.pid}`);
      try { proc.kill(); } catch {}
    }, timeoutSec * 1000);

    proc.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    if (stdinText != null) {
      proc.stdin.write(stdinText, 'utf8');
    }
    proc.stdin.end();

    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut, durationMs: Math.round(performance.now() - t0) });
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, durationMs: Math.round(performance.now() - t0) });
    });
  });
}

function parseJsonTail(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch {}
  // Fallback: last JSON line if any extra output preceded it
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const l of lines) {
    const t = l.trim();
    if (t.startsWith('{') && t.endsWith('}')) {
      try { return JSON.parse(t); } catch {}
    }
  }
  return null;
}

async function main() {
  const effectivePrompt = buildEffectivePrompt(w);
  appendLog(`=== TURN ${w.turns} START (${w.target} | model=${w.model || 'default'} | mode=${w.mode}) ===`);
  appendLog(`PROMPT: ${w.last_prompt.slice(0, 400)}`);

  let res;
  if (w.target === 'claude') {
    const args = ['/c', 'claude', '-p', '--output-format', 'json', '--permission-mode', mapClaudePermissionMode(w.mode)];
    if (w.turns === 1) {
      args.push('--session-id', w.session_id);
    } else {
      args.push('--resume', w.session_id);
    }
    if (w.model) args.push('--model', w.model);
    if (w.effort) args.push('--effort', w.effort);
    if (w.max_budget_usd != null) args.push('--max-budget-usd', String(w.max_budget_usd));
    // Prompt passed via stdin to prevent Windows cmd.exe metacharacter issues
    res = await runProcess('cmd.exe', args, w.cwd, effectivePrompt, w.timeout_sec || 300);
  } else {
    const args = ['--output-format', 'json', '--mode', mapAgyMode(w.mode)];
    if (w.session_id) args.push('--conversation', w.session_id);
    if (w.model) args.push('--model', w.model);
    if (w.effort) args.push('--effort', w.effort);
    if (w.timeout_sec) args.push('--print-timeout', `${w.timeout_sec}s`);
    // Attach prompt with --print=... directly via CreateProcess (shell: false)
    args.push(`--print=${effectivePrompt}`);
    res = await runProcess('agy.exe', args, w.cwd, null, w.timeout_sec || 300);
  }

  const parsed = parseJsonTail(res.stdout);
  const now = Date.now();
  let newSessionId = w.session_id;
  let resultText = '';
  let turnCost = 0;
  let isErr = res.timedOut || res.code !== 0;

  if (w.target === 'claude' && parsed) {
    if (parsed.session_id) newSessionId = parsed.session_id;
    resultText = String(parsed.result || '').trim();
    if (typeof parsed.total_cost_usd === 'number') turnCost = parsed.total_cost_usd;
    if (parsed.is_error) isErr = true;
  } else if (w.target === 'antigravity' && parsed) {
    if (parsed.conversation_id) newSessionId = parsed.conversation_id;
    resultText = String(parsed.response || '').trim();
    if (parsed.status && parsed.status !== 'SUCCESS') isErr = true;
  } else if (!parsed) {
    resultText = String(res.stdout || '').trim();
  }

  if (isErr) {
    const errMsg = res.timedOut
      ? `Timeout after ${w.timeout_sec}s`
      : (resultText || res.stderr.trim() || `Process exited with code ${res.code}`).slice(0, 1000);
    appendLog(`ERROR (${res.durationMs}ms): ${errMsg}`);
    db.prepare(`
      UPDATE workers SET
        session_id = ?, status = 'ERROR', pid = NULL, error = ?, last_duration_ms = ?,
        cost_usd = cost_usd + ?, updated_at = ?
      WHERE id = ?
    `).run(newSessionId, errMsg, res.durationMs, turnCost, now, w.id);
    db.prepare(`
      INSERT INTO worker_events (worker_id, turn, role, text, created_at)
      VALUES (?, ?, 'error', ?, ?)
    `).run(w.id, w.turns, errMsg, now);
  } else {
    const blockedMatch = resultText.match(/^BLOQUEADO:\s*(.+)$/is);
    const nextStatus = blockedMatch ? 'WAITING_HUMAN' : 'DONE';
    const question = blockedMatch ? blockedMatch[1].trim().slice(0, 800) : null;
    // Keep DB summary compact (full output stays in log file)
    const compactSummary = resultText.length > 2000
      ? resultText.slice(0, 1900) + `\n... [truncado; log completo em ${w.log_path}]`
      : resultText;

    appendLog(`STATUS=${nextStatus} (${res.durationMs}ms | cost=$${turnCost.toFixed(5)})`);
    appendLog(`OUTPUT:\n${resultText}`);

    db.prepare(`
      UPDATE workers SET
        session_id = ?, status = ?, pid = NULL, last_summary = ?, question = ?, error = NULL,
        last_duration_ms = ?, cost_usd = cost_usd + ?, updated_at = ?
      WHERE id = ?
    `).run(newSessionId, nextStatus, compactSummary, question, res.durationMs, turnCost, now, w.id);
    db.prepare(`
      INSERT INTO worker_events (worker_id, turn, role, text, created_at)
      VALUES (?, ?, 'worker', ?, ?)
    `).run(w.id, w.turns, resultText, now);
  }

  signalWake();
  db.close();
}

main().catch((e) => {
  try {
    appendLog(`FATAL: ${e.message}`);
    db.prepare(`UPDATE workers SET status = 'ERROR', pid = NULL, error = ?, updated_at = ? WHERE id = ?`)
      .run(String(e.message), Date.now(), workerId);
    signalWake();
    db.close();
  } catch {}
  process.exit(1);
});
