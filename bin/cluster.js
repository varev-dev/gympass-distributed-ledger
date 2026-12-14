#!/usr/bin/env node
// Zarządzanie lokalnym klastrem 3 węzłów (3 niezależne procesy, każdy z własnym katalogiem danych).
//
//   ./cluster reset                 – czysty stan: kasuje data/ i wallets/, tworzy klucz emitenta i genesis
//   ./cluster start [A B C] [--mode ap]
//   ./cluster stop  [A B C]         – SIGKILL (symulacja awarii)
//   ./cluster status
//   ./cluster partition "A|B,C"     – rozdziela łączność między grupami węzłów
//   ./cluster heal                  – przywraca łączność
//   ./cluster mode cp|ap            – tryb zapisu (domyślnie cp = wymagane quorum)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DATA_DIR, WALLET_DIR, ROOT, loadClusterConfig, generateKeyPair, short } from '../src/common.js';

const cfg = loadClusterConfig();
const ALL = Object.keys(cfg.nodes);
const url = (n) => `http://127.0.0.1:${cfg.nodes[n].port}`;
const pidFile = (n) => path.join(DATA_DIR, n, 'node.pid');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidOf(n) {
  try {
    const pid = Number(fs.readFileSync(pidFile(n), 'utf8'));
    process.kill(pid, 0);
    return pid;
  } catch { return null; }
}
async function getStatus(n) {
  try { const r = await fetch(`${url(n)}/api/status`, { signal: AbortSignal.timeout(800) }); return await r.json(); } catch { return null; }
}
// token klastra (ten sam we wszystkich data/X/node.json) – wymagany przez /admin/* i /peer/*
const clusterToken = (n) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, n, 'node.json'), 'utf8')).clusterToken;
async function post(n, p, body) {
  const r = await fetch(`${url(n)}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cluster-token': clusterToken(n) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(2000) });
  return r.json();
}

function stop(ids) {
  for (const n of ids) {
    const pid = pidOf(n);
    if (!pid) { console.log(`node ${n}: not running`); continue; }
    process.kill(pid, 'SIGKILL');
    fs.rmSync(pidFile(n), { force: true });
    console.log(`node ${n}: KILLED (pid ${pid})`);
  }
}

async function start(ids, mode) {
  for (const n of ids) {
    if (!fs.existsSync(path.join(DATA_DIR, n, 'node.json'))) { console.error('No genesis. Run: ./cluster reset'); process.exit(1); }
    if (pidOf(n)) { console.log(`node ${n}: already running (pid ${pidOf(n)})`); continue; }
    const out = fs.openSync(path.join(DATA_DIR, n, 'node.log'), 'a');
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'node.js'), '--id', n, '--mode', mode],
      { detached: true, stdio: ['ignore', out, out], env: process.env });
    child.unref();
    fs.writeFileSync(pidFile(n), String(child.pid));
    for (let i = 0; i < 50 && !(await getStatus(n)); i++) await sleep(100);
    console.log(`node ${n}: started pid ${child.pid}  ${url(n)}  (log: data/${n}/node.log)`);
  }
}

async function status() {
  console.log('node  state    mode  ops  assets  stateHash     partitioned-from  peers');
  for (const n of ALL) {
    const s = await getStatus(n);
    if (!s) { console.log(`${n.padEnd(5)} DOWN`); continue; }
    console.log(`${n.padEnd(5)} UP       ${s.mode.padEnd(5)} ${String(s.ops).padEnd(4)} ${String(s.assets).padEnd(7)} ${short(s.stateHash, 12)}  ${(s.blocked.join(',') || '-').padEnd(17)} ${Object.entries(s.peers).map(([k, v]) => `${k}:${v}`).join(' ')}`);
  }
}

async function partition(spec) {
  const groups = spec.split('|').map((g) => g.split(',').map((x) => x.trim()).filter(Boolean));
  for (const n of ALL) {
    const mine = groups.find((g) => g.includes(n)) ?? [n];
    const blocked = ALL.filter((x) => !mine.includes(x));
    const s = await post(n, '/admin/net', { blocked }).catch(() => null);
    console.log(`node ${n}: ${s ? `cut off from [${blocked.join(',') || '-'}]` : 'DOWN (skipped)'}`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const ids = rest.filter((x) => ALL.includes(x));
const modeArg = rest.includes('--mode') ? rest[rest.indexOf('--mode') + 1] : 'cp';
switch (cmd) {
  case 'reset': {
    stop(ALL.filter(pidOf));
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.rmSync(WALLET_DIR, { recursive: true, force: true });
    fs.rmSync(path.join(ROOT, 'demo-ops'), { recursive: true, force: true });
    fs.mkdirSync(WALLET_DIR, { recursive: true });
    // Emitent (Issuer) – jedyny klucz uprawniony do ISSUE. Jego klucz prywatny leży w portfelu, nie w węzłach.
    const issuer = generateKeyPair();
    fs.writeFileSync(path.join(WALLET_DIR, 'Issuer.json'), JSON.stringify({ name: 'Issuer', ...issuer }, null, 2), { mode: 0o600 });
    const genesis = { issuers: [issuer.publicKey], createdAt: new Date().toISOString() };
    const clusterToken = crypto.randomBytes(16).toString('hex');
    for (const n of ALL) {
      fs.mkdirSync(path.join(DATA_DIR, n), { recursive: true });
      fs.writeFileSync(path.join(DATA_DIR, n, 'node.json'), JSON.stringify({ genesis, clusterToken }, null, 2));
    }
    console.log(`Clean state created. Issuer public key: ${issuer.publicKey}`);
    console.log(`Node dirs: ${ALL.map((n) => `data/${n}/`).join(' ')}   wallets: wallets/`);
    break;
  }
  case 'start': await start(ids.length ? ids : ALL, modeArg); break;
  case 'stop': stop(ids.length ? ids : ALL); break;
  case 'status': await status(); break;
  case 'partition': await partition(rest.join('')); break;
  case 'heal': await partition(ALL.join(',')); break;
  case 'mode': for (const n of ALL) { const s = await post(n, '/admin/mode', { mode: rest[0] }).catch(() => null); console.log(`node ${n}: ${s ? `mode=${s.mode}` : 'DOWN'}`); } break;
  default:
    console.log('usage: ./cluster reset | start [A B C] [--mode ap] | stop [A B C] | status | partition "A|B,C" | heal | mode cp|ap');
}
