#!/usr/bin/env node
// NIEZALEŻNY WERYFIKATOR PODPISANEJ HISTORII (R10).
//
// Celowo nie importuje niczego z src/ (osobna implementacja reguł) i nie łączy się z żadnym API.
// Czyta surowe pliki z dysku, samodzielnie sprawdza każdy podpis Ed25519, każdy identyfikator (SHA-256),
// ciągłość łańcucha hashy `prev` i uprawnienia, po czym sam wylicza właściciela i status.
// Nie ufa węzłom: sfałszowany lub zmieniony wpis po prostu nie przejdzie weryfikacji podpisu.
//
//   ./verify data/A data/B data/C --asset A3        # katalogi danych węzłów (ops.jsonl + node.json)
//   ./verify proof.jsonl --issuer <pubkey> --asset A3   # wyeksportowany log (./asset export > proof.jsonl)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
const assetRef = opt('asset');
const issuerArg = opt('issuer');
const sources = argv;
if (!sources.length) { console.log('usage: verify <data/A | log.jsonl>... [--asset A3] [--issuer <pubkey>]'); process.exit(1); }

const canonical = (v) => v === null || typeof v !== 'object' ? JSON.stringify(v)
  : Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
function sigOk(body, sig) {
  try {
    const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: body.signer }, format: 'jwk' });
    return crypto.verify(null, Buffer.from(canonical(body)), pub, Buffer.from(sig, 'base64'));
  } catch { return false; }
}

function load(src) {
  let file = src, issuers = issuerArg ? [issuerArg] : null;
  if (fs.statSync(src).isDirectory()) {
    file = path.join(src, 'ops.jsonl');
    issuers ??= JSON.parse(fs.readFileSync(path.join(src, 'node.json'), 'utf8')).genesis.issuers;
  }
  if (!issuers) throw new Error(`${src}: pass --issuer <pubkey> (or a node data directory)`);
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()) : [];
  return { issuers, lines };
}

function evaluate({ issuers, lines }) {
  const ops = new Map(); let bad = 0;
  for (const l of lines) {
    const op = JSON.parse(l);
    if (!op.sig || !sigOk(op.body, op.sig)) { bad++; continue; } // niepodpisane / sfałszowane = ignorowane
    ops.set(hash(canonical(op.body)), op.body);
  }
  const ids = [...ops.keys()].sort();
  const names = new Map(), keys = new Map();
  for (const id of ids) {
    const b = ops.get(id);
    if (b.type === 'REGISTER' && !names.has(b.name) && !keys.has(b.signer)) { names.set(b.name, b.signer); keys.set(b.signer, b.name); }
  }
  const who = (k) => (issuers.includes(k) ? 'Issuer' : keys.get(k) ?? '?');
  const next = new Map();
  for (const id of ids) {
    const b = ops.get(id);
    if (b.type === 'TRANSFER' || b.type === 'REDEEM') { if (!next.has(b.prev)) next.set(b.prev, []); next.get(b.prev).push(id); }
  }
  const assets = new Map();
  for (const id of ids) {
    const b = ops.get(id);
    if (b.type !== 'ISSUE' || assets.has(b.asset) || !issuers.includes(b.signer) || !keys.has(b.to)) continue;
    const a = { id: b.asset, label: b.label, owner: b.to, status: 'ACTIVE', head: id, chain: [{ id, type: 'ISSUE', from: null, to: b.to, signer: b.signer }] };
    for (;;) {
      const nid = (next.get(a.head) ?? []).find((cid) => {
        const c = ops.get(cid);
        return c.asset === a.id && a.status === 'ACTIVE' && c.signer === a.owner &&
          (c.type === 'REDEEM' || (keys.has(c.to) && c.to !== a.owner));
      }); // pierwszy w kolejności opId = najmniejszy opId
      if (!nid) break;
      const c = ops.get(nid);
      a.chain.push({ id: nid, type: c.type, prev: c.prev, from: a.owner, to: c.type === 'TRANSFER' ? c.to : null, signer: c.signer });
      if (c.type === 'TRANSFER') a.owner = c.to; else a.status = 'REDEEMED';
      a.head = nid;
    }
    assets.set(a.id, a);
  }
  return { total: lines.length, valid: ops.size, bad, assets, who };
}

const results = sources.map((s) => ({ src: s, ...evaluate(load(s)) }));
const pick = (r) => !assetRef ? null : r.assets.get(assetRef) ?? [...r.assets.values()].find((a) => a.label === assetRef || a.id.startsWith(assetRef));

for (const r of results) {
  console.log(`\n== source: ${r.src}  (${r.total} log entries, ${r.valid} with valid Ed25519 signature, ${r.bad} rejected)`);
  const a = pick(r);
  if (!assetRef) { for (const x of r.assets.values()) console.log(`   ${(x.label ?? '-').padEnd(5)} ${x.id}  owner=${r.who(x.owner)}  status=${x.status}`); continue; }
  if (!a) { console.log(`   asset ${assetRef}: NOT FOUND`); continue; }
  console.log(`   asset ${a.label ?? ''} ${a.id}`);
  for (const [i, e] of a.chain.entries()) {
    const link = i === 0 ? 'genesis issuer key ✔' : `prev=${e.prev.slice(0, 10)}… = previous opId ✔`;
    console.log(`   #${i} ${e.type.padEnd(8)} ${String(e.from ? r.who(e.from) : '-').padEnd(8)} → ${String(e.to ? r.who(e.to) : '-').padEnd(8)} opId=sha256 ${e.id.slice(0, 16)}… sig by ${r.who(e.signer)} ✔  ${link}`);
  }
  console.log(`   VERIFIED STATE: owner=${r.who(a.owner)} status=${a.status}`);
}
if (assetRef && results.length > 1) {
  const st = results.map((r) => { const a = pick(r); return a ? `${r.who(a.owner)}/${a.status}/${a.head}` : 'missing'; });
  console.log(st.every((s) => s === st[0]) ? `\nALL ${results.length} SOURCES AGREE: ${st[0].split('/').slice(0, 2).join(' ')}` : `\nSOURCES DISAGREE: ${st.join(' | ')}`);
}
