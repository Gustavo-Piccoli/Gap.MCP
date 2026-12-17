#!/usr/bin/env node
// Interactive & CLI terminal dashboard for ag-cc-bridge workers (Claude Code + Antigravity)
// Usage:
//   node bridge-console.mjs                -> interactive live console
//   node bridge-console.mjs --once         -> print current worker table and exit
//   node bridge-console.mjs --logs <id>    -> print turn history for worker
//   node bridge-console.mjs --reply <id> <text...> -> send direct human reply to worker

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { SIG_PATH, openDb, sanitizeWorkerId, startWorkerTurn } from './bridge-core.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
};

function colorStatus(st) {
  switch (st) {
    case 'RUNNING': return `${ANSI.cyan}${ANSI.bold}RODANDO${ANSI.reset}`;
    case 'WAITING_HUMAN': return `${ANSI.yellow}${ANSI.bold}AGUARDANDO VOCE${ANSI.reset}`;
    case 'DONE': return `${ANSI.green}CONCLUIDO${ANSI.reset}`;
    case 'ERROR': return `${ANSI.red}${ANSI.bold}ERRO${ANSI.reset}`;
    default: return st;
  }
}

function pad(str, len) {
  const s = String(str ?? '');
  return s.length >= len ? s.slice(0, len - 1) + '…' : s + ' '.repeat(len - s.length);
}

function fmtDur(ms) {
  if (!ms) return '-';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function printTable(db, limit = 25) {
  const rows = db.prepare('SELECT * FROM workers ORDER BY updated_at DESC LIMIT ?').all(limit);
  console.log(`\n${ANSI.bold}=== ag-cc-bridge | Workers (${rows.length}) ===${ANSI.reset}`);
  if (rows.length === 0) {
    console.log(`${ANSI.dim}(nenhum worker despachado ainda)${ANSI.reset}\n`);
    return;
  }
  console.log(
    `${ANSI.dim}${pad('WORKER', 22)} ${pad('TARGET', 12)} ${pad('STATUS', 16)} ${pad('MODELO', 22)} ${pad('T', 3)} ${pad('TEMPO', 7)} ${pad('CUSTO', 8)}${ANSI.reset}`
  );
  console.log(`${ANSI.dim}${'-'.repeat(96)}${ANSI.reset}`);
  for (const w of rows) {
    const cost = w.cost_usd ? `$${w.cost_usd.toFixed(4)}` : '-';
    const stPadded = colorStatus(w.status) + ' '.repeat(Math.max(0, 16 - (w.status === 'WAITING_HUMAN' ? 15 : w.status === 'DONE' ? 9 : w.status === 'RUNNING' ? 7 : 4)));
    console.log(
      `${pad(w.id, 22)} ${pad(w.target, 12)} ${stPadded} ${pad(w.model || 'default', 22)} ${pad(w.turns, 3)} ${pad(fmtDur(w.last_duration_ms), 7)} ${pad(cost, 8)}`
    );
    if (w.status === 'WAITING_HUMAN' && w.question) {
      console.log(`   ${ANSI.yellow}? DUVIDA: ${w.question}${ANSI.reset}`);
    } else if (w.status === 'ERROR' && w.error) {
      console.log(`   ${ANSI.red}! ERRO: ${w.error.split('\n')[0].slice(0, 110)}${ANSI.reset}`);
    } else if (w.last_summary) {
      const firstLine = w.last_summary.replace(/\s+/g, ' ').slice(0, 100);
      console.log(`   ${ANSI.dim}> ${firstLine}${ANSI.reset}`);
    }
  }
  console.log('');
}

function printLogs(db, rawId) {
  const id = sanitizeWorkerId(rawId);
  const w = db.prepare('SELECT * FROM workers WHERE id = ?').get(id);
  if (!w) {
    console.log(`${ANSI.red}Worker nao encontrado: ${id}${ANSI.reset}`);
    return;
  }
  console.log(`\n${ANSI.bold}=== Worker: ${w.id} (${w.target}) | ${colorStatus(w.status)} ===${ANSI.reset}`);
  console.log(`Session ID: ${w.session_id || '-'} | CWD: ${w.cwd}`);
  console.log(`Model: ${w.model || 'default'} | Mode: ${w.mode} | Turns: ${w.turns} | Log: ${w.log_path}\n`);
  const events = db.prepare('SELECT * FROM worker_events WHERE worker_id = ? ORDER BY id ASC').all(id);
  for (const ev of events) {
    const ts = new Date(ev.created_at).toLocaleTimeString();
    const tag = ev.role === 'human'
      ? `${ANSI.magenta}[VOCE t${ev.turn}]${ANSI.reset}`
      : ev.role === 'manager'
        ? `${ANSI.cyan}[GERENTE t${ev.turn}]${ANSI.reset}`
        : ev.role === 'error'
          ? `${ANSI.red}[ERRO t${ev.turn}]${ANSI.reset}`
          : `${ANSI.green}[WORKER t${ev.turn}]${ANSI.reset}`;
    console.log(`${ANSI.dim}${ts}${ANSI.reset} ${tag}${ev.ref ? ` (ref: ${ev.ref})` : ''}`);
    console.log(ev.text);
    console.log('');
  }
}

function replyWorker(db, rawId, text) {
  const id = sanitizeWorkerId(rawId);
  const w = db.prepare('SELECT * FROM workers WHERE id = ?').get(id);
  if (!w) {
    console.log(`${ANSI.red}Worker nao encontrado: ${id}${ANSI.reset}`);
    return;
  }
  if (!text.trim()) {
    console.log(`${ANSI.yellow}Uso: reply <worker> <sua resposta>${ANSI.reset}`);
    return;
  }
  try {
    const res = startWorkerTurn(db, { worker: id, prompt: text, role: 'human' });
    console.log(`${ANSI.green}Resposta enviada para "${id}" (turno ${res.turn}, pid ${res.pid}). Acompanhe aqui no painel.${ANSI.reset}`);
  } catch (e) {
    console.log(`${ANSI.red}Erro ao responder "${id}": ${e.message}${ANSI.reset}`);
  }
}

function openWorkerInteractive(db, rawId, desktopApp = false) {
  const id = sanitizeWorkerId(rawId);
  const w = db.prepare('SELECT * FROM workers WHERE id = ?').get(id);
  if (!w) {
    console.log(`${ANSI.red}Worker nao encontrado: ${id}${ANSI.reset}`);
    return;
  }
  if (w.status === 'RUNNING') {
    console.log(`${ANSI.yellow}Worker "${id}" ainda esta RODANDO. Aguarde concluir o turno antes de abrir interativamente.${ANSI.reset}`);
    return;
  }
  if (!w.session_id) {
    console.log(`${ANSI.red}Worker "${id}" ainda nao possui session_id persistido.${ANSI.reset}`);
    return;
  }

  if (desktopApp) {
    if (w.target !== 'claude') {
      console.log(`${ANSI.yellow}open-app so existe para workers Claude Code. Para Antigravity use: open ${id}${ANSI.reset}`);
      return;
    }
    console.log(`Abrindo sessao "${id}" (${w.session_id}) no aplicativo do Claude Desktop...`);
    const p = spawn('cmd.exe', ['/c', 'claude', '--desktop', '--resume', w.session_id], {
      cwd: w.cwd, detached: true, stdio: 'ignore', windowsHide: true,
    });
    p.unref();
    return;
  }

  const innerCmd = w.target === 'claude'
    ? `claude --resume ${w.session_id}`
    : `agy --conversation ${w.session_id}`;

  console.log(`Abrindo "${id}" em nova aba do terminal: ${innerCmd}`);
  // Try Windows Terminal first, fallback to cmd start
  const wt = spawn('wt.exe', ['-w', '0', 'new-tab', '--title', `${w.target}: ${id}`, '-d', w.cwd, 'powershell.exe', '-NoExit', '-Command', innerCmd], {
    detached: true, stdio: 'ignore',
  });
  wt.on('error', () => {
    const fb = spawn('cmd.exe', ['/c', 'start', `"${w.target}: ${id}"`, '/D', w.cwd, 'powershell.exe', '-NoExit', '-Command', innerCmd], {
      detached: true, stdio: 'ignore',
    });
    fb.unref();
  });
  wt.unref();
}

function printHelp() {
  console.log(`
${ANSI.bold}Comandos disponiveis:${ANSI.reset}
  ${ANSI.cyan}list${ANSI.reset} (ou Enter)             Lista todos os workers (Claude + Antigravity)
  ${ANSI.cyan}logs <worker>${ANSI.reset}               Mostra historico completo de turnos do worker
  ${ANSI.cyan}reply <worker> <mensagem>${ANSI.reset}   Responde diretamente a um worker sem sair do painel
  ${ANSI.cyan}open <worker>${ANSI.reset}               Abre a sessao completa do worker em nova aba do terminal
  ${ANSI.cyan}open-app <worker>${ANSI.reset}           Abre worker Claude direto no aplicativo Claude Desktop
  ${ANSI.cyan}clear${ANSI.reset}                       Limpa a tela
  ${ANSI.cyan}help${ANSI.reset} / ${ANSI.cyan}quit${ANSI.reset}                 Ajuda / Sair
`);
}

// --- Entrypoint ---
const db = openDb();
const argv = process.argv.slice(2);

if (argv[0] === '--once') {
  printTable(db);
  db.close();
  process.exit(0);
}
if (argv[0] === '--logs' && argv[1]) {
  printLogs(db, argv[1]);
  db.close();
  process.exit(0);
}
if (argv[0] === '--reply' && argv[1]) {
  replyWorker(db, argv[1], argv.slice(2).join(' '));
  db.close();
  process.exit(0);
}

// Interactive mode with live fs.watch updates
const lastSeen = new Map();
function snapshotStates() {
  const rows = db.prepare('SELECT id, target, status, turns, question, last_summary, error, updated_at FROM workers').all();
  const changes = [];
  for (const r of rows) {
    const key = `${r.status}:${r.turns}:${r.updated_at}`;
    if (lastSeen.get(r.id) !== key) {
      if (lastSeen.size > 0) changes.push(r);
      lastSeen.set(r.id, key);
    }
  }
  return changes;
}

snapshotStates();
printTable(db);
console.log(`${ANSI.dim}Monitorando atualizacoes em tempo real. Digite "help" para ver os comandos.${ANSI.reset}`);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'bridge> ' });

let watcher = null;
try {
  watcher = fs.watch(SIG_PATH, () => {
    const changes = snapshotStates();
    if (changes.length === 0) return;
    process.stdout.write('\r\x1b[K');
    for (const c of changes) {
      if (c.status === 'WAITING_HUMAN') process.stdout.write('\x07'); // subtle terminal alert
      const detail = c.status === 'WAITING_HUMAN'
        ? `DUVIDA: ${c.question}`
        : c.status === 'ERROR'
          ? `ERRO: ${(c.error || '').slice(0, 100)}`
          : c.status === 'DONE'
            ? (c.last_summary || '').replace(/\s+/g, ' ').slice(0, 100)
            : `turno ${c.turns} iniciado`;
      console.log(`${ANSI.dim}[${new Date().toLocaleTimeString()}]${ANSI.reset} ${ANSI.bold}${c.id}${ANSI.reset} (${c.target}) -> ${colorStatus(c.status)} | ${detail}`);
    }
    rl.prompt(true);
  });
} catch {}

rl.prompt();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed || trimmed === 'list' || trimmed === 'ls') {
    printTable(db);
  } else if (trimmed === 'help' || trimmed === '?') {
    printHelp();
  } else if (trimmed === 'clear' || trimmed === 'cls') {
    console.clear();
    printTable(db);
  } else if (trimmed === 'quit' || trimmed === 'exit' || trimmed === 'q') {
    rl.close();
    return;
  } else if (trimmed.startsWith('logs ') || trimmed.startsWith('show ')) {
    printLogs(db, trimmed.split(/\s+/)[1]);
  } else if (trimmed.startsWith('reply ')) {
    const m = trimmed.match(/^reply\s+(\S+)\s+([\s\S]+)$/);
    if (!m) console.log(`${ANSI.yellow}Uso: reply <worker> <mensagem>${ANSI.reset}`);
    else replyWorker(db, m[1], m[2]);
  } else if (trimmed.startsWith('open-app ')) {
    openWorkerInteractive(db, trimmed.split(/\s+/)[1], true);
  } else if (trimmed.startsWith('open ')) {
    openWorkerInteractive(db, trimmed.split(/\s+/)[1], false);
  } else {
    console.log(`${ANSI.yellow}Comando desconhecido. Digite "help" para listar.${ANSI.reset}`);
  }
  rl.prompt();
});

rl.on('close', () => {
  if (watcher) { try { watcher.close(); } catch {} }
  try { db.close(); } catch {}
  process.exit(0);
});
