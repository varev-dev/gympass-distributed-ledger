#!/usr/bin/env node
// Klient użytkownika (portfel + interfejs). Klucze prywatne leżą WYŁĄCZNIE tutaj: wallets/<Name>.json.
// Węzły nigdy nie widzą klucza prywatnego – dostają tylko podpisaną operację {body, sig}.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WALLET_DIR, loadClusterConfig, generateKeyPair, signBody, opIdOf, short } from '../src/common.js';

const cfg = loadClusterConfig();
const NODES = Object.keys(cfg.nodes);
const url = (n) => `http://127.0.0.1:${cfg.nodes[n].port}`;

// ---------- argumenty ----------
const raw = process.argv.slice(2);
const flags = {}; const pos = [];
const BOOL = new Set(['json', 'unsigned']);
for (let i = 0; i < raw.length; i++) {
  if (raw[i].startsWith('--')) { const k = raw[i].slice(2); flags[k] = BOOL.has(k) ? true : raw[++i]; } else pos.push(raw[i]);
}
const JSON_OUT = !!flags.json;
const C = process.stdout.isTTY && !JSON_OUT
  ? { g: (s) => `\x1b[1;32m${s}\x1b[0m`, r: (s) => `\x1b[1;31m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, b: (s) => `\x1b[1m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m` }
  : { g: String, r: String, y: String, b: String, d: String };
const die = (m) => { console.error(C.r(`error: ${m}`)); process.exit(1); };

// ---------- HTTP ----------
async function http(node, p, body) {
  const r = await fetch(`${url(node)}${p}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  return { status: r.status, data: await r.json() };
}
let chosenNode = null;
async function pickNode() {
  if (chosenNode) return chosenNode;
  if (flags.node) { if (!cfg.nodes[flags.node]) die(`unknown node ${flags.node}`); return (chosenNode = flags.node); }
  for (const n of NODES) { // automatyczny failover: pierwszy działający węzeł
    try { await http(n, '/api/status'); if (!JSON_OUT) console.error(C.d(`(via node ${n})`)); return (chosenNode = n); } catch {}
  }
  die('no node reachable – is the cluster running? (./cluster start)');
}
async function api(p, body) {
  const n = await pickNode();
  try { return await http(n, p, body); } catch (e) { die(`node ${n} unreachable (${e.cause?.code ?? e.message})`); }
}

// ---------- portfel ----------
const walletPath = (name) => path.join(WALLET_DIR, `${name}.json`);
function wallet(name) {
  if (!name) die('missing --as <User>');
  if (!fs.existsSync(walletPath(name))) die(`no wallet for "${name}" in ${WALLET_DIR}`);
  return JSON.parse(fs.readFileSync(walletPath(name), 'utf8'));
}
async function userKey(name) {
  const { data } = await api('/api/users');
  const u = data.find((x) => x.name === name);
  if (!u) die(`user "${name}" is not registered`);
  return u.publicKey;
}
async function getAsset(ref) {
  const { status, data } = await api(`/api/assets/${encodeURIComponent(ref)}`);
  if (status !== 200) die(`asset "${ref}" not found on node ${chosenNode}`);
  return data;
}

// ---------- prezentacja ----------
const fmtAsset = (a) => `${C.b(a.label ?? short(a.id))}  id=${a.id}\n   owner=${C.b(a.ownerName)}  status=${C.b(a.status)}  seq=${a.seq}  head=${short(a.head, 12)}  ${C.d(`(read from node ${a.node})`)}`;
function printResult(r, extra = {}) {
  if (JSON_OUT) return console.log(JSON.stringify({ ...r, ...extra }));
  const tag = r.result === 'SUCCESS' ? C.g('RESULT: SUCCESS') : C.r(`RESULT: REJECTED – ${r.reason}`);
  console.log(`${tag}   opId=${short(r.opId, 16)}  node=${r.node}${r.replicatedTo ? `  replicated to: ${r.replicatedTo.join(',')}` : ''}`);
}
async function printStateAfter(ref) {
  if (JSON_OUT || !ref) return;
  try { const a = await getAsset(ref); console.log(`   state now: ${fmtAsset(a)}`); } catch {}
}

// ---------- budowanie i wysyłanie operacji ----------
function finalize(body, signerName) {
  const op = { body };
  if (!flags.unsigned) {
    const signWith = flags['sign-with'] ?? signerName; // --sign-with: podpis kluczem INNEGO użytkownika
    op.sig = signBody(body, wallet(signWith).privateKeyPem);
  }
  return op;
}
async function dispatch(op, ref) {
  const id = opIdOf(op.body);
  for (const f of [flags.out, flags.save].filter(Boolean)) {
    fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(op, null, 2));
    if (!JSON_OUT) console.log(C.d(`saved exact signed operation to ${f}`));
  }
  if (flags.out) { // tylko przygotuj, nie wysyłaj
    if (JSON_OUT) console.log(JSON.stringify({ prepared: flags.out, opId: id }));
    else console.log(`PREPARED (not sent)  opId=${short(id, 16)}  ${op.body.type} prev=${short(op.body.prev, 12)}`);
    return;
  }
  const { data } = await api('/api/ops', op);
  printResult(data);
  await printStateAfter(ref);
  process.exitCode = data.result === 'SUCCESS' ? 0 : 3;
}

const [cmd, ...args] = pos;
switch (cmd) {
  case 'user': {
    if (args[0] !== 'create' || !args[1]) die('usage: user create <Name>');
    const name = args[1];
    if (fs.existsSync(walletPath(name))) die(`wallet ${walletPath(name)} already exists`);
    const kp = generateKeyPair();
    fs.mkdirSync(WALLET_DIR, { recursive: true });
    fs.writeFileSync(walletPath(name), JSON.stringify({ name, ...kp }, null, 2), { mode: 0o600 });
    if (!JSON_OUT) console.log(`key pair generated locally -> ${walletPath(name)} (private key never leaves this file)`);
    const body = { type: 'REGISTER', name, signer: kp.publicKey, ts: Date.now() };
    const { data } = await api('/api/ops', finalize(body, name));
    printResult(data, { publicKey: kp.publicKey });
    if (!JSON_OUT && data.result === 'SUCCESS') console.log(`   user ${C.b(name)} publicKey=${kp.publicKey}`);
    break;
  }
  case 'users': {
    const { data } = await api('/api/users');
    if (JSON_OUT) { console.log(JSON.stringify(data)); break; }
    for (const u of data) console.log(`${u.name.padEnd(10)} ${u.publicKey}`);
    break;
  }
  case 'wallet': {
    const w = wallet(args[0]);
    console.log(`wallet file : ${walletPath(args[0])}  (mode ${(fs.statSync(walletPath(args[0])).mode & 0o777).toString(8)})`);
    console.log(`public key  : ${w.publicKey}`);
    console.log(`private key : PKCS#8 Ed25519, stored only in this file (${w.privateKeyPem.length} bytes PEM)`);
    break;
  }
  case 'issue': {
    if (!args[0]) die('usage: issue <ToUser> [--label A1]');
    const body = { type: 'ISSUE', asset: crypto.randomUUID(), label: flags.label, to: await userKey(args[0]),
      signer: wallet('Issuer').publicKey, ts: Date.now() };
    if (!JSON_OUT) console.log(`→ ISSUE ${flags.label ?? ''} uuid=${body.asset} to ${args[0]}`);
    await dispatch(finalize(body, 'Issuer'), body.asset);
    break;
  }
  case 'transfer':
  case 'redeem': {
    const [ref, toName] = args;
    if (!ref || (cmd === 'transfer' && !toName)) die(`usage: ${cmd} <asset> ${cmd === 'transfer' ? '<ToUser> ' : ''}--as <User>`);
    const a = await getAsset(ref);
    const me = wallet(flags.as);
    const body = { type: cmd.toUpperCase(), asset: a.id, prev: a.head, signer: me.publicKey, ts: Date.now() };
    if (cmd === 'transfer') body.to = await userKey(toName);
    if (!JSON_OUT) {
      const how = flags.unsigned ? C.y('WITHOUT signature') : flags['sign-with'] ? C.y(`signed with ${flags['sign-with']}'s key`) : `signed by ${flags.as}`;
      console.log(`→ ${body.type} ${a.label ?? short(a.id)} ${cmd === 'transfer' ? `${flags.as} → ${toName}` : `by ${flags.as}`}  (${how}, prev=${short(a.head, 12)})`);
    }
    await dispatch(finalize(body, flags.as), a.id);
    break;
  }
  case 'submit': {
    if (!args[0]) die('usage: submit <file.json> [--node X]');
    const op = JSON.parse(fs.readFileSync(args[0], 'utf8'));
    if (!JSON_OUT) console.log(`→ re-sending EXACT operation from ${args[0]} (opId=${short(opIdOf(op.body), 16)}, no new signature)`);
    const { data } = await api('/api/ops', op);
    printResult(data);
    await printStateAfter(op.body.asset);
    process.exitCode = data.result === 'SUCCESS' ? 0 : 3;
    break;
  }
  case 'race': { // równoczesne wysłanie dwóch operacji do dwóch węzłów: plik@WĘZEŁ plik@WĘZEŁ
    const jobs = args.map((s) => { const [file, n] = s.split('@'); return { file, n, op: JSON.parse(fs.readFileSync(file, 'utf8')) }; });
    const results = await Promise.all(jobs.map((j) => http(j.n, '/api/ops', j.op).then((r) => r.data, (e) => ({ result: 'FAILED', reason: e.message, node: j.n }))));
    if (JSON_OUT) { console.log(JSON.stringify(results)); break; }
    jobs.forEach((j, i) => { process.stdout.write(`${j.file} @ ${j.n}: `); printResult(results[i]); });
    console.log(C.y('(provisional: local answers; the canonical result is decided after synchronisation)'));

    // czekamy, aż wszystkie osiągalne węzły mają ten sam stateHash (max ~10 s)
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    let synced = false;
    while (Date.now() - t0 < 10000) {
      const st = await Promise.all(NODES.map((n) => http(n, '/api/status').then((r) => r.data.stateHash, () => null)));
      const live = st.filter((h) => h !== null);
      if (live.length && live.every((h) => h === live[0])) { synced = true; break; }
      await sleep(200);
    }
    if (!synced) console.log(C.r('WARNING: nodes did not converge to the same stateHash within 10 s – result below may not be final'));
    else console.log(C.d(`(converged after ${Date.now() - t0} ms)`));

    // wynik kanoniczny: właściciel na każdym węźle + zwycięzca i operacje SUPERSEDED
    const ref = jobs[0].op?.body?.asset;
    if (!ref) break;
    console.log(C.b('\ncanonical result:'));
    const views = [];
    for (const n of NODES) {
      try {
        const { status, data } = await http(n, `/api/assets/${encodeURIComponent(ref)}`);
        if (status === 200) { views.push({ n, data }); console.log(`  ${n}  owner=${C.b(data.ownerName)}  status=${data.status}  head=${short(data.head, 12)}`); }
        else console.log(`  ${n}  ${C.y('(asset not known on this node)')}`);
      } catch { console.log(`  ${n}  ${C.y('DOWN')}`); }
    }
    const a = views[0]?.data;
    if (a) {
      const raced = new Set(jobs.map((j) => opIdOf(j.op.body)));
      const win = a.history.find((h) => raced.has(h.opId));
      if (win) console.log(`  winner: ${short(win.opId, 16)}  ${win.type} → ${win.toName ?? '-'}`);
      for (const c of a.conflicts.filter((c) => raced.has(c.opId))) {
        console.log(C.y(`  superseded: ${c.opId.slice(0, 16)}  ${c.type} → ${c.to ?? '-'}: ${c.reason}`));
      }
      for (const j of jobs.filter((j) => !a.history.some((h) => h.opId === opIdOf(j.op.body)) && !a.conflicts.some((c) => c.opId === opIdOf(j.op.body)))) {
        console.log(C.y(`  not in canonical state: ${short(opIdOf(j.op.body), 16)} (${j.file}) – rejected or not stored`));
      }
    }
    break;
  }
  case 'show':
  case 'owner': {
    const a = await getAsset(args[0]);
    if (JSON_OUT) { console.log(JSON.stringify(a)); break; }
    if (cmd === 'owner') console.log(`owner of ${a.label ?? a.id}: ${C.b(a.ownerName)}  (${a.owner})  ${C.d(`node ${a.node}`)}`);
    else console.log(fmtAsset(a));
    break;
  }
  case 'history': {
    const a = await getAsset(args[0]);
    if (JSON_OUT) { console.log(JSON.stringify(a)); break; }
    console.log(fmtAsset(a));
    console.log(C.b('\n seq  type      from      to        assetId   opId (unique)                                                     signed by'));
    for (const h of a.history) {
      console.log(` ${String(h.seq).padEnd(4)} ${h.type.padEnd(9)} ${(h.fromName ?? '-').padEnd(9)} ${(h.toName ?? '-').padEnd(9)} ${short(h.assetId).padEnd(9)} ${h.opId}  ${h.signerName}`);
    }
    if (a.conflicts.length) {
      console.log(C.y('\n conflicting operations NOT in canonical state:'));
      for (const c of a.conflicts) console.log(`   ${c.opId.slice(0, 16)} ${c.type} → ${c.to ?? '-'}: ${c.reason}`);
    }
    break;
  }
  case 'list': {
    const { data } = await api('/api/assets');
    if (JSON_OUT) { console.log(JSON.stringify(data)); break; }
    for (const a of data) console.log(`${(a.label ?? '-').padEnd(6)} ${a.id}  ${a.ownerName.padEnd(8)} ${a.status.padEnd(9)} seq=${a.seq}`);
    break;
  }
  case 'compare': { // odczyt bezpośrednio z każdego węzła
    const out = [];
    for (const n of NODES) {
      try {
        const { status, data } = await http(n, `/api/assets/${encodeURIComponent(args[0])}`);
        out.push(status === 200 ? { node: n, owner: data.ownerName, status: data.status, seq: data.seq, head: data.head, stateHash: data.stateHash } : { node: n, missing: true });
      } catch { out.push({ node: n, down: true }); }
    }
    if (JSON_OUT) { console.log(JSON.stringify(out)); break; }
    console.log(C.b('node  owner     status     seq  head          node stateHash'));
    for (const o of out) {
      if (o.down) console.log(`${o.node.padEnd(5)} ${C.y('DOWN')}`);
      else if (o.missing) console.log(`${o.node.padEnd(5)} ${C.y('(asset not known on this node yet)')}`);
      else console.log(`${o.node.padEnd(5)} ${o.owner.padEnd(9)} ${o.status.padEnd(10)} ${String(o.seq).padEnd(4)} ${short(o.head, 12)}  ${short(o.stateHash, 12)}`);
    }
    const live = out.filter((o) => !o.down && !o.missing);
    const same = live.length > 0 && live.every((o) => o.head === live[0].head && o.stateHash === live[0].stateHash);
    console.log(same ? C.g(`CONSISTENT across ${live.map((o) => o.node).join(',')}`) : C.r('DIVERGENT views (expected only during a partition / before sync)'));
    break;
  }
  case 'export': { // pełna podpisana historia jako JSONL (do niezależnej weryfikacji)
    const { data } = await api('/api/ops');
    process.stdout.write(data.map((o) => JSON.stringify(o)).join('\n') + '\n');
    break;
  }
  default:
    console.log(`usage:
  ./asset user create <Name>                 generate key pair locally + register user
  ./asset users | list | wallet <Name>
  ./asset issue <ToUser> --label A1          create asset (signed by Issuer)
  ./asset show|owner|history <asset>         <asset> = label (A1), uuid or uuid prefix
  ./asset transfer <asset> <ToUser> --as <User> [--unsigned] [--sign-with <Other>] [--save f.json] [--out f.json]
  ./asset redeem <asset> --as <User>         [same flags]
  ./asset submit <f.json>                    re-send an exact saved operation
  ./asset race <f1.json>@A <f2.json>@B       send two operations concurrently to two nodes
  ./asset compare <asset>                    read the asset directly from every node
  ./asset export > ops.jsonl                 dump the whole signed log
global: --node A|B|C (default: first reachable node), --json`);
}
