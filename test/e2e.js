#!/usr/bin/env node
// Automatyczna próba generalna T1–T14 (te same polecenia co w DEMO.md, w trybie --json + asercje).
// UWAGA: zaczyna od czystego stanu (./cluster reset) – kasuje data/ i wallets/.
//   npm test
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/common.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let current = null;

function sh(bin, args) {
  const r = spawnSync(process.execPath, [path.join(ROOT, bin), ...args], { cwd: ROOT, encoding: 'utf8' });
  if (r.stderr && r.stderr.includes('error:')) throw new Error(`${bin} ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout;
}
const cluster = (...a) => sh('bin/cluster.js', a);
const cli = (...a) => { const out = sh('bin/cli.js', [...a, '--json']).trim().split('\n').pop(); return JSON.parse(out); };
const verify = (...a) => sh('verifier/verify.js', a);
const state = (ref, node) => cli('show', ref, ...(node ? ['--node', node] : []));
const compare = (ref) => cli('compare', ref);

function check(cond, msg) {
  console.log(`   ${cond ? '✔' : '✘'} ${msg}`);
  if (!cond) current.ok = false;
}
async function test(name, fn) {
  current = { name, ok: true };
  console.log(`\n${name}`);
  try { await fn(); } catch (e) { check(false, `exception: ${e.message}`); }
  results.push(current);
}
const consistent = (cmp, owner, status) => cmp.every((o) => !o.down && !o.missing && o.owner === owner && o.status === status) &&
  cmp.every((o) => o.head === cmp[0].head && o.stateHash === cmp[0].stateHash);
const OPS = path.join(ROOT, 'demo-ops');

// ------------------------------------------------------------------
cluster('reset');
cluster('start');
fs.mkdirSync(OPS, { recursive: true });
for (const u of ['Alice', 'Bob', 'Charlie']) {
  const r = cli('user', 'create', u);
  console.log(`setup: user ${u} -> ${r.result}`);
}

await test('T1 issue', () => {
  const r = cli('issue', 'Alice', '--label', 'A1');
  check(r.result === 'SUCCESS', `issue SUCCESS (${r.reason ?? ''})`);
  const a = state('A1');
  check(a.ownerName === 'Alice' && a.status === 'ACTIVE' && a.id.length === 36, `A1 ${a.id} owner=${a.ownerName} status=${a.status}`);
});
await test('T2 owner read', () => {
  check(state('A1').ownerName === 'Alice', 'owner of A1 = Alice');
});
await test('T3 transfer Alice -> Bob', () => {
  check(cli('transfer', 'A1', 'Bob', '--as', 'Alice').result === 'SUCCESS', 'transfer SUCCESS');
  const a = state('A1'); check(a.ownerName === 'Bob' && a.status === 'ACTIVE', `owner=${a.ownerName} status=${a.status}`);
});
await test('T4 transfer by non-owner (Charlie)', () => {
  const r = cli('transfer', 'A1', 'Charlie', '--as', 'Charlie');
  check(r.result === 'REJECTED', `REJECTED (${r.reason})`);
  const a = state('A1'); check(a.ownerName === 'Bob' && a.status === 'ACTIVE', `owner=${a.ownerName} status=${a.status}`);
});
await test('T5 redeem by Bob', () => {
  check(cli('redeem', 'A1', '--as', 'Bob').result === 'SUCCESS', 'redeem SUCCESS');
  const a = state('A1'); check(a.ownerName === 'Bob' && a.status === 'REDEEMED', `owner=${a.ownerName} status=${a.status}`);
});
await test('T6 redeem again + transfer after redeem', () => {
  const r1 = cli('redeem', 'A1', '--as', 'Bob'); check(r1.result === 'REJECTED', `2nd redeem REJECTED (${r1.reason})`);
  let a = state('A1'); check(a.ownerName === 'Bob' && a.status === 'REDEEMED', `owner=${a.ownerName} status=${a.status}`);
  const r2 = cli('transfer', 'A1', 'Charlie', '--as', 'Bob'); check(r2.result === 'REJECTED', `transfer REJECTED (${r2.reason})`);
  a = state('A1'); check(a.ownerName === 'Bob' && a.status === 'REDEEMED', `owner=${a.ownerName} status=${a.status}`);
});
await test('T7 cryptographic authorization', () => {
  cli('issue', 'Alice', '--label', 'A2');
  const r1 = cli('transfer', 'A2', 'Bob', '--as', 'Alice', '--unsigned'); check(r1.result === 'REJECTED', `unsigned REJECTED (${r1.reason})`);
  check(state('A2').ownerName === 'Alice', 'A2 still Alice');
  const r2 = cli('transfer', 'A2', 'Bob', '--as', 'Alice', '--sign-with', 'Charlie'); check(r2.result === 'REJECTED', `signed by Charlie REJECTED (${r2.reason})`);
  check(state('A2').ownerName === 'Alice', 'A2 still Alice');
  const r3 = cli('transfer', 'A2', 'Bob', '--as', 'Bob'); check(r3.result === 'REJECTED', `Bob's own signature REJECTED (${r3.reason})`);
  const r4 = cli('transfer', 'A2', 'Bob', '--as', 'Alice', '--save', path.join(OPS, 'T7-alice-A2-to-bob.json'));
  check(r4.result === 'SUCCESS', 'signed by Alice SUCCESS');
  check(state('A2').ownerName === 'Bob', 'A2 owner = Bob');
  const leaked = ['A', 'B', 'C'].some((n) => fs.readFileSync(path.join(ROOT, 'data', n, 'ops.jsonl'), 'utf8').includes('PRIVATE KEY'));
  check(!leaked, 'no private key material in any node data dir');
});
await test('T8 replay of the exact same signed operation', () => {
  for (const n of ['A', 'B', 'C']) {
    const r = cli('submit', path.join(OPS, 'T7-alice-A2-to-bob.json'), '--node', n);
    check(r.result === 'REJECTED', `replay via node ${n} REJECTED (${r.reason})`);
  }
  const a = state('A2'); check(a.ownerName === 'Bob' && a.seq === 1, `A2 owner=${a.ownerName}, only 1 transfer in history`);
});
await test('T9 history', () => {
  cli('issue', 'Alice', '--label', 'A3');
  cli('transfer', 'A3', 'Bob', '--as', 'Alice');
  cli('transfer', 'A3', 'Charlie', '--as', 'Bob');
  cli('redeem', 'A3', '--as', 'Charlie');
  const a = state('A3');
  check(a.history.map((h) => h.type).join(',') === 'ISSUE,TRANSFER,TRANSFER,REDEEM', `order: ${a.history.map((h) => h.type)}`);
  check(a.history.every((h) => h.opId && h.assetId === a.id && 'from' in h && 'to' in h), 'every entry: type, assetId, from, to, opId');
  check(new Set(a.history.map((h) => h.opId)).size === 4, 'operation ids unique');
  check(a.ownerName === 'Charlie' && a.status === 'REDEEMED', `final ${a.ownerName}/${a.status}`);
});
await test('T10 independent verification (no API, raw signed logs)', () => {
  const out = verify('data/A', 'data/B', 'data/C', '--asset', 'A3');
  check(/ALL 3 SOURCES AGREE: Charlie REDEEMED/.test(out), 'verifier on 3 node dirs: Charlie REDEEMED');
  fs.writeFileSync(path.join(OPS, 'proof.jsonl'), sh('bin/cli.js', ['export', '--node', 'B']));
  const issuer = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/A/node.json'), 'utf8')).genesis.issuers[0];
  // manipulacja: podmieniamy właściciela w kopii logu -> podpis przestaje się zgadzać
  const tampered = fs.readFileSync(path.join(OPS, 'proof.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => {
    const o = JSON.parse(l); if (o.body.type === 'REDEEM' && o.body.asset === state('A3').id) o.body.signer = o.body.signer.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
    return JSON.stringify(o);
  }).join('\n');
  fs.writeFileSync(path.join(OPS, 'proof-tampered.jsonl'), tampered);
  check(/VERIFIED STATE: owner=Charlie status=REDEEMED/.test(verify(path.join(OPS, 'proof.jsonl'), '--issuer', issuer, '--asset', 'A3')), 'exported proof verifies');
  check(/VERIFIED STATE: owner=Charlie status=ACTIVE/.test(verify(path.join(OPS, 'proof-tampered.jsonl'), '--issuer', issuer, '--asset', 'A3')), 'tampered entry is rejected by signature check');
});
await test('T11 replication', async () => {
  cli('issue', 'Alice', '--label', 'A4', '--node', 'A');
  check(cli('transfer', 'A4', 'Bob', '--as', 'Alice', '--node', 'A').result === 'SUCCESS', 'transfer via node A');
  for (const n of ['B', 'C']) { const a = state('A4', n); check(a.ownerName === 'Bob' && a.status === 'ACTIVE', `node ${n}: ${a.ownerName}/${a.status}`); }
});
await test('T12 node failure + automatic resync', async () => {
  cluster('stop', 'A');
  const r = cli('transfer', 'A4', 'Charlie', '--as', 'Bob', '--node', 'B');
  check(r.result === 'SUCCESS', `transfer via B while A is down (${r.reason ?? r.replicatedTo})`);
  const c = state('A4', 'C'); check(c.ownerName === 'Charlie' && c.status === 'ACTIVE', `node C: ${c.ownerName}/${c.status}`);
  cluster('start', 'A');
  await sleep(2500);
  check(consistent(compare('A4'), 'Charlie', 'ACTIVE'), 'after restart A,B,C all: Charlie/ACTIVE (same head + stateHash)');
});
await test('T13 conflicting operations (same initial state)', async () => {
  cli('issue', 'Alice', '--label', 'A5');
  cli('transfer', 'A5', 'Bob', '--as', 'Alice', '--out', path.join(OPS, 'T13-t1-bob.json'));
  cli('transfer', 'A5', 'Charlie', '--as', 'Alice', '--out', path.join(OPS, 'T13-t2-charlie.json'));
  const r1 = cli('submit', path.join(OPS, 'T13-t1-bob.json'), '--node', 'A');
  const r2 = cli('submit', path.join(OPS, 'T13-t2-charlie.json'), '--node', 'B');
  check(r1.result === 'SUCCESS' && r2.result === 'REJECTED', `t1@A ${r1.result}, t2@B ${r2.result} (${r2.reason})`);
  await sleep(1500);
  check(consistent(compare('A5'), 'Bob', 'ACTIVE'), 'all nodes: A5 -> Bob, exactly one transfer canonical');

  // wariant „wyścig”: obie operacje wysłane równocześnie do dwóch węzłów
  cli('issue', 'Alice', '--label', 'A5r');
  const f1 = path.join(OPS, 'T13r-t1-bob.json'), f2 = path.join(OPS, 'T13r-t2-charlie.json');
  const o1 = cli('transfer', 'A5r', 'Bob', '--as', 'Alice', '--out', f1);
  const o2 = cli('transfer', 'A5r', 'Charlie', '--as', 'Alice', '--out', f2);
  const race = cli('race', `${f1}@A`, `${f2}@B`);
  console.log(`     race answers: ${race.map((x) => `${x.node}:${x.result}`).join(' ')}`);
  await sleep(2000);
  const winner = o1.opId < o2.opId ? 'Bob' : 'Charlie';
  const a = state('A5r');
  check(consistent(compare('A5r'), winner, 'ACTIVE'), `race converged on all nodes to ${winner} (op with lower opId)`);
  check(a.history.length === 2, 'exactly one transfer in canonical history');
});
await test('T14 partition A | B,C and convergence (CP mode)', async () => {
  cli('issue', 'Alice', '--label', 'A6');
  await sleep(1200);
  check(consistent(compare('A6'), 'Alice', 'ACTIVE'), 'start: A6 -> Alice on A,B,C');
  const t1 = path.join(OPS, 'T14-t1-bob.json'), t2 = path.join(OPS, 'T14-t2-charlie.json');
  cli('transfer', 'A6', 'Bob', '--as', 'Alice', '--out', t1);
  cli('transfer', 'A6', 'Charlie', '--as', 'Alice', '--out', t2);
  cluster('partition', 'A|B,C');
  await sleep(300);
  const r1 = cli('submit', t1, '--node', 'A');
  const r2 = cli('submit', t2, '--node', 'B');
  console.log(`     during partition: t1@A ${r1.result} (${r1.reason ?? ''}), t2@B ${r2.result}`);
  check(r2.result === 'SUCCESS', 'majority side accepts');
  cluster('heal');
  await sleep(2500);
  const cmp = compare('A6');
  check(consistent(cmp, cmp[0].owner, 'ACTIVE') && ['Bob', 'Charlie'].includes(cmp[0].owner), `after heal all nodes: ${cmp.map((o) => `${o.node}=${o.owner}`).join(' ')}`);
});
await test('T14b partition with AP mode (both sides accept, deterministic merge)', async () => {
  cluster('mode', 'ap');
  cli('issue', 'Alice', '--label', 'A7');
  await sleep(1200);
  const t1 = path.join(OPS, 'T14b-t1-bob.json'), t2 = path.join(OPS, 'T14b-t2-charlie.json');
  const o1 = cli('transfer', 'A7', 'Bob', '--as', 'Alice', '--out', t1);
  const o2 = cli('transfer', 'A7', 'Charlie', '--as', 'Alice', '--out', t2);
  cluster('partition', 'A|B,C');
  await sleep(300);
  const r1 = cli('submit', t1, '--node', 'A'), r2 = cli('submit', t2, '--node', 'B');
  check(r1.result === 'SUCCESS' && r2.result === 'SUCCESS', 'both sides accept locally (AP)');
  const split = compare('A7');
  check(split[0].owner === 'Bob' && split[1].owner === 'Charlie', `split-brain during partition: A=${split[0].owner} B=${split[1].owner}`);
  cluster('heal');
  await sleep(2500);
  const winner = o1.opId < o2.opId ? 'Bob' : 'Charlie';
  check(consistent(compare('A7'), winner, 'ACTIVE'), `after heal all nodes converge to ${winner} (lower opId)`);
  cluster('mode', 'cp');
});

cluster('stop');
console.log('\n================ SUMMARY ================');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
const ok = results.every((r) => r.ok);
console.log(ok ? '\nALL TESTS PASSED' : '\nSOME TESTS FAILED');
process.exit(ok ? 0 : 1);
