// Węzeł systemu: własny trwały stan (data/<ID>/ops.jsonl), własne API HTTP, replikacja do pozostałych węzłów.
//
//   node src/node.js --id A [--mode cp|ap]
//
// Replikacja:
//   * push  – po przyjęciu operacji węzeł natychmiast wysyła ją do peerów,
//   * pull  – co SYNC_MS każdy węzeł pobiera zbiór operacji od każdego osiągalnego peera (anti-entropy).
//     Dzięki temu węzeł po restarcie lub po zakończeniu partycji sam dociąga brakujące operacje (R12, R14).
// Tryb zapisu:
//   * cp (domyślny) – operacja klienta zostaje przyjęta tylko, jeśli trafiła do większości węzłów (2 z 3).
//     Mniejszość podczas partycji ODMAWIA (NO_QUORUM), dzięki czemu nie powstaje rozbieżna historia.
//   * ap – węzeł przyjmuje zapis lokalnie zawsze; po połączeniu konflikt rozstrzyga reguła z ledger.js.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ROOT, loadClusterConfig, opIdOf, short } from './common.js';
import { checkSchema, checkAuthenticity, computeState, validateSubmission } from './ledger.js';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const ID = arg('id');
const cfg = loadClusterConfig();
if (!cfg.nodes[ID]) { console.error(`Unknown node id "${ID}". Known: ${Object.keys(cfg.nodes)}`); process.exit(1); }
const PORT = cfg.nodes[ID].port;
const PEERS = Object.keys(cfg.nodes).filter((n) => n !== ID);
const MAJORITY = Math.floor(Object.keys(cfg.nodes).length / 2) + 1;
const SYNC_MS = cfg.syncIntervalMs ?? 1000;
let mode = arg('mode', 'cp');

const dir = path.join(DATA_DIR, ID);
const OPS_FILE = path.join(dir, 'ops.jsonl');
const node = JSON.parse(fs.readFileSync(path.join(dir, 'node.json'), 'utf8')); // { genesis, clusterToken }
const genesis = node.genesis;

const log = (...m) => console.log(new Date().toISOString().slice(11, 23), `[${ID}]`, ...m);

// ---------- trwały stan ----------
const ops = new Map();
if (fs.existsSync(OPS_FILE)) {
  let bad = 0;
  fs.readFileSync(OPS_FILE, 'utf8').split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let op;
    try { op = JSON.parse(line); } catch {
      bad++; log(`WARNING: skipping corrupt line ${i + 1} in ops.jsonl`);
      return;
    }
    if (!checkSchema(op) && !checkAuthenticity(op)) ops.set(opIdOf(op.body), op);
  });
  // np. ostatnia linia urwana po kill -9 w trakcie zapisu: przepisujemy plik bez uszkodzonych linii,
  // żeby kolejny appendFileSync nie skleił się z urwanym fragmentem
  if (bad) {
    const tmp = OPS_FILE + '.tmp';
    fs.writeFileSync(tmp, [...ops.values()].map((op) => JSON.stringify(op) + '\n').join(''));
    fs.renameSync(tmp, OPS_FILE);
    log(`rewrote ops.jsonl: removed ${bad} corrupt line(s), kept ${ops.size} op(s)`);
  }
}
let state = computeState(ops, genesis);
log(`loaded ${ops.size} ops from disk, stateHash=${short(state.stateHash, 12)}, mode=${mode}`);

/** Dodaje poprawnie podpisaną operację do zbioru (idempotentnie). */
function addOp(op) {
  const id = opIdOf(op.body);
  if (ops.has(id) || checkSchema(op) || checkAuthenticity(op)) return false;
  const clean = { body: op.body, sig: op.sig };
  ops.set(id, clean);
  fs.appendFileSync(OPS_FILE, JSON.stringify(clean) + '\n');
  return true;
}
function recompute() {
  const before = state.stateHash;
  state = computeState(ops, genesis);
  if (state.stateHash !== before) log(`state -> ${short(state.stateHash, 12)} (${ops.size} ops)`);
}

// ---------- sieć / symulacja partycji ----------
let blocked = new Set(); // peery, z którymi "nie ma łączności" (oba kierunki)
const peerStatus = Object.fromEntries(PEERS.map((p) => [p, 'unknown']));
const peerUrl = (p) => `http://127.0.0.1:${cfg.nodes[p].port}`;
const peerHeaders = { 'content-type': 'application/json', 'x-node-id': ID, 'x-cluster-token': node.clusterToken };

async function pushToPeers(opList) {
  const res = await Promise.allSettled(PEERS.filter((p) => !blocked.has(p)).map(async (p) => {
    const r = await fetch(`${peerUrl(p)}/peer/ops`, { method: 'POST', headers: peerHeaders,
      body: JSON.stringify(opList), signal: AbortSignal.timeout(1000) });
    if (!r.ok) throw new Error(String(r.status));
    return p;
  }));
  return res.filter((r) => r.status === 'fulfilled').map((r) => r.value);
}

async function syncOnce() {
  for (const p of PEERS) {
    if (blocked.has(p)) { peerStatus[p] = 'partitioned'; continue; }
    try {
      const r = await fetch(`${peerUrl(p)}/peer/ops`, { headers: peerHeaders, signal: AbortSignal.timeout(1000) });
      if (!r.ok) throw new Error(String(r.status));
      const list = await r.json();
      let n = 0;
      for (const op of list) if (addOp(op)) n++;
      if (n) { log(`anti-entropy: pulled ${n} new op(s) from ${p}`); recompute(); }
      peerStatus[p] = 'up';
    } catch { peerStatus[p] = 'down'; }
  }
}
setInterval(syncOnce, SYNC_MS);
setTimeout(syncOnce, 200);

// ---------- przyjmowanie operacji od klientów ----------
let lock = Promise.resolve(); // serializacja zgłoszeń w obrębie węzła
function submit(op) {
  const run = lock.then(() => doSubmit(op));
  lock = run.catch(() => {});
  return run;
}
async function doSubmit(op) {
  const reason = validateSubmission(op, ops, state, genesis);
  const opId = op?.body ? opIdOf(op.body) : null;
  if (reason) return { result: 'REJECTED', reason, opId, node: ID };
  const clean = { body: op.body, sig: op.sig };
  let replicatedTo;
  if (mode === 'cp') {
    const acks = await pushToPeers([clean]);
    if (acks.length + 1 < MAJORITY) {
      return { result: 'REJECTED', reason: `NO_QUORUM (reached ${acks.length + 1}/${PEERS.length + 1} nodes, need ${MAJORITY})`, opId, node: ID };
    }
    addOp(clean); recompute();
    replicatedTo = [ID, ...acks];
  } else {
    addOp(clean); recompute();
    replicatedTo = [ID, ...(await pushToPeers([clean]))];
  }
  return { result: 'SUCCESS', opId, node: ID, mode, replicatedTo };
}

// ---------- HTTP ----------
function findAsset(ref) {
  if (state.assets.has(ref)) return state.assets.get(ref);
  const all = [...state.assets.values()];
  const byLabel = all.filter((a) => a.label === ref);
  if (byLabel.length === 1) return byLabel[0];
  const byPrefix = all.filter((a) => a.id.startsWith(ref));
  return byPrefix.length === 1 ? byPrefix[0] : null;
}
const statusObj = () => ({ node: ID, port: PORT, mode, ops: ops.size, stateHash: state.stateHash,
  blocked: [...blocked], peers: peerStatus, assets: state.assets.size, users: state.users.size });

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj, null, 2)); };
const readJson = (req) => new Promise((ok, fail) => {
  let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => { try { ok(s ? JSON.parse(s) : null); } catch (e) { fail(e); } });
});

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p.startsWith('/peer/')) {
      const from = req.headers['x-node-id'];
      if (req.headers['x-cluster-token'] !== node.clusterToken) return send(res, 403, { error: 'bad cluster token' });
      if (blocked.has(from)) { req.resume(); return send(res, 503, { error: 'partitioned' }); }
      if (p === '/peer/ops' && req.method === 'GET') return send(res, 200, [...ops.values()]);
      if (p === '/peer/ops' && req.method === 'POST') {
        const list = await readJson(req); let n = 0;
        for (const op of list) if (addOp(op)) n++;
        if (n) { log(`received ${n} op(s) pushed by ${from}`); recompute(); }
        return send(res, 200, { stored: n });
      }
    }
    if (p.startsWith('/admin/') && req.headers['x-cluster-token'] !== node.clusterToken) {
      return send(res, 403, { error: 'bad cluster token' });
    }
    if (p === '/admin/net' && req.method === 'POST') {
      blocked = new Set((await readJson(req)).blocked ?? []);
      log(blocked.size ? `NETWORK PARTITION: no link to ${[...blocked]}` : 'network healed: links to all peers');
      return send(res, 200, statusObj());
    }
    if (p === '/admin/mode' && req.method === 'POST') {
      mode = (await readJson(req)).mode === 'ap' ? 'ap' : 'cp'; log(`write mode -> ${mode}`);
      return send(res, 200, statusObj());
    }
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(ROOT, 'src', 'ui.html')));
    }
    if (p.startsWith('/api/')) { // panel WWW jednego węzła może wysyłać operacje także do pozostałych węzłów
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-allow-headers', 'content-type');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    }
    if (p === '/api/nodes') return send(res, 200, cfg.nodes);
    if (p === '/api/status') return send(res, 200, statusObj());
    if (p === '/api/users') return send(res, 200, [...state.users.values()]);
    if (p === '/api/ops' && req.method === 'GET') return send(res, 200, [...ops.values()]);
    if (p === '/api/ops' && req.method === 'POST') {
      const r = await submit(await readJson(req));
      log(`${r.result} ${r.reason ?? ''} op=${short(r.opId, 12)}`);
      return send(res, r.result === 'SUCCESS' ? 200 : 409, r);
    }
    if (p === '/api/assets') {
      return send(res, 200, [...state.assets.values()].map(({ history, conflicts, ...a }) => a));
    }
    const m = p.match(/^\/api\/assets\/([^/]+)$/);
    if (m) {
      const a = findAsset(decodeURIComponent(m[1]));
      return a ? send(res, 200, { ...a, node: ID, stateHash: state.stateHash }) : send(res, 404, { error: 'asset not found' });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 400, { error: String(e.message ?? e) });
  }
}).listen(PORT, '127.0.0.1', () => log(`listening on http://127.0.0.1:${PORT}  peers=${PEERS}`));
