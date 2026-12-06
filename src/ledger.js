// Deterministyczna maszyna stanów.
//
// Stan jest CZYSTĄ FUNKCJĄ zbioru podpisanych operacji (+ genesis). Dwa węzły, które mają ten sam
// zbiór operacji, zawsze wyliczą ten sam stan, niezależnie od kolejności, w jakiej operacje do nich dotarły.
//
// Każde aktywo to łańcuch hashy: ISSUE -> TRANSFER/REDEEM -> ..., każda operacja wskazuje polem `prev`
// opId operacji, na której stanie została zbudowana (i którą podpisał właściciel).
//
// REGUŁA KONFLIKTU (R13): jeśli kilka poprawnych operacji wskazuje ten sam `prev` (ten sam stan
// początkowy), do stanu kanonicznego trafia ta o NAJMNIEJSZYM opId (porównanie leksykograficzne hex).
// Pozostałe są oznaczane jako SUPERSEDED. Reguła nie zależy od czasu, kolejności przyjścia ani węzła.
import { canon, sha256, opIdOf, verifySignature } from './common.js';

export const TYPES = ['REGISTER', 'ISSUE', 'TRANSFER', 'REDEEM'];
const isKey = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(x);
const isHex64 = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);

/** Walidacja struktury operacji (bez stanu). Zwraca kod błędu lub null. */
export function checkSchema(op) {
  const b = op?.body;
  if (!b || typeof b !== 'object') return 'MALFORMED';
  if (!TYPES.includes(b.type)) return 'UNKNOWN_TYPE';
  if (!isKey(b.signer)) return 'MALFORMED_SIGNER';
  if (typeof b.ts !== 'number') return 'MALFORMED_TS';
  switch (b.type) {
    case 'REGISTER':
      if (typeof b.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(b.name)) return 'MALFORMED_NAME';
      break;
    case 'ISSUE':
      if (typeof b.asset !== 'string' || b.asset.length < 8) return 'MALFORMED_ASSET';
      if (!isKey(b.to)) return 'MALFORMED_TO';
      if (b.label !== undefined && typeof b.label !== 'string') return 'MALFORMED_LABEL';
      break;
    case 'TRANSFER':
      if (!isKey(b.to)) return 'MALFORMED_TO';
    // fallthrough
    case 'REDEEM':
      if (typeof b.asset !== 'string') return 'MALFORMED_ASSET';
      if (!isHex64(b.prev)) return 'MALFORMED_PREV';
      break;
  }
  return null;
}

/** Operacja może trafić do zbioru tylko z poprawnym podpisem właściciela klucza `signer`. */
export function checkAuthenticity(op) {
  if (op.sig === undefined || op.sig === null || op.sig === '') return 'MISSING_SIGNATURE';
  if (!verifySignature(op.body, op.sig)) return 'INVALID_SIGNATURE';
  return null;
}

/**
 * Wylicza stan kanoniczny.
 * @param {Map<string,{body,sig}>} ops  opId -> operacja (tylko poprawnie podpisane)
 * @param {{issuers:string[]}} genesis
 */
export function computeState(ops, genesis) {
  const sorted = [...ops.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)); // deterministycznie: po opId
  const issuers = new Set(genesis.issuers);

  // 1) Rejestr użytkowników: nazwa i klucz muszą być unikalne; przy konflikcie wygrywa najmniejszy opId.
  const byName = new Map(), byKey = new Map();
  for (const [id, op] of sorted) {
    const b = op.body;
    if (b.type !== 'REGISTER') continue;
    if (byName.has(b.name) || byKey.has(b.signer)) continue;
    byName.set(b.name, { name: b.name, publicKey: b.signer, opId: id });
    byKey.set(b.signer, b.name);
  }
  const nameOf = (k) => (issuers.has(k) ? 'Issuer' : byKey.get(k) ?? `?${k.slice(0, 6)}`);

  // 2) Indeks dzieci: prev -> operacje TRANSFER/REDEEM (w kolejności opId).
  const children = new Map();
  for (const [id, op] of sorted) {
    if (op.body.type !== 'TRANSFER' && op.body.type !== 'REDEEM') continue;
    if (!children.has(op.body.prev)) children.set(op.body.prev, []);
    children.get(op.body.prev).push([id, op]);
  }

  // 3) Aktywa: idziemy po łańcuchu od ISSUE, na każdym kroku wybierając najmniejszy poprawny opId.
  const assets = new Map();
  for (const [id, op] of sorted) {
    const b = op.body;
    if (b.type !== 'ISSUE') continue;
    if (assets.has(b.asset)) { // konkurencyjne ISSUE tego samego uuid
      assets.get(b.asset).conflicts.push({ opId: id, type: 'ISSUE', reason: 'SUPERSEDED_LOWER_OPID_WINS' });
      continue;
    }
    if (!issuers.has(b.signer) || !byKey.has(b.to)) continue;
    const a = {
      id: b.asset, label: b.label ?? null, owner: b.to, ownerName: nameOf(b.to), status: 'ACTIVE', seq: 0, head: id,
      history: [entry(0, id, b, null)], conflicts: [],
    };
    for (;;) {
      const cands = children.get(a.head) ?? [];
      let chosen = null;
      for (const [cid, cop] of cands) {
        const why = stepError(a, cop.body, byKey);
        if (!why && !chosen) { chosen = [cid, cop]; continue; }
        a.conflicts.push({ opId: cid, type: cop.body.type, prev: cop.body.prev, to: cop.body.to ? nameOf(cop.body.to) : null,
          reason: why ?? `SUPERSEDED_BY ${chosen[0].slice(0, 12)} (lower opId wins)` });
      }
      if (!chosen) break;
      const [cid, cop] = chosen;
      a.seq += 1;
      a.history.push(entry(a.seq, cid, cop.body, a.owner));
      if (cop.body.type === 'TRANSFER') a.owner = cop.body.to; else a.status = 'REDEEMED';
      a.ownerName = nameOf(a.owner);
      a.head = cid;
    }
    assets.set(b.asset, a);
  }

  function entry(seq, opId, b, fromKey) {
    const to = b.type === 'REDEEM' ? null : b.to;
    return { seq, opId, type: b.type, assetId: b.asset, from: fromKey, fromName: fromKey ? nameOf(fromKey) : null,
      to, toName: to ? nameOf(to) : null, signer: b.signer, signerName: nameOf(b.signer), ts: b.ts };
  }

  const digest = {
    users: [...byName.values()].map((u) => [u.name, u.publicKey]),
    assets: [...assets.values()].map((a) => [a.id, a.owner, a.status, a.head]).sort(),
  };
  return { users: byName, usersByKey: byKey, assets, stateHash: sha256(canon(digest)), nameOf };
}

/** Czy operacja TRANSFER/REDEEM jest poprawnym kolejnym krokiem dla aktywa w stanie `a`. */
function stepError(a, b, byKey) {
  if (b.asset !== a.id) return 'ASSET_MISMATCH';
  if (a.status === 'REDEEMED') return 'ASSET_REDEEMED';
  if (b.signer !== a.owner) return 'NOT_OWNER';
  if (b.type === 'TRANSFER') {
    if (!byKey.has(b.to)) return 'UNKNOWN_RECIPIENT';
    if (b.to === a.owner) return 'SELF_TRANSFER';
  }
  return null;
}

/**
 * Walidacja operacji zgłoszonej przez klienta względem bieżącego stanu węzła.
 * Zwraca kod odrzucenia lub null (= można przyjąć).
 */
export function validateSubmission(op, ops, state, genesis) {
  const schema = checkSchema(op);
  if (schema) return schema;
  const auth = checkAuthenticity(op);
  if (auth) return auth;
  const id = opIdOf(op.body);
  if (ops.has(id)) return 'DUPLICATE_REPLAY (this exact signed operation was already executed)';
  const b = op.body;
  switch (b.type) {
    case 'REGISTER':
      if (state.users.has(b.name)) return 'NAME_TAKEN';
      if (state.usersByKey.has(b.signer)) return 'KEY_ALREADY_REGISTERED';
      return null;
    case 'ISSUE':
      if (!genesis.issuers.includes(b.signer)) return 'NOT_ISSUER';
      if (!state.usersByKey.has(b.to)) return 'UNKNOWN_RECIPIENT';
      if (state.assets.has(b.asset)) return 'ASSET_EXISTS';
      if (b.label && [...state.assets.values()].some((a) => a.label === b.label)) return 'LABEL_TAKEN';
      return null;
    default: {
      const a = state.assets.get(b.asset);
      if (!a) return 'UNKNOWN_ASSET';
      if (b.prev !== a.head) {
        return a.status === 'REDEEMED' ? 'ASSET_REDEEMED'
          : `CONFLICT_STALE_STATE (op built on ${b.prev.slice(0, 12)}, current head is ${a.head.slice(0, 12)})`;
      }
      return stepError(a, b, state.usersByKey);
    }
  }
}
