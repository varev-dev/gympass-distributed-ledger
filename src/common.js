// Wspólne prymitywy: kanoniczny JSON, SHA-256, podpisy Ed25519, konfiguracja klastra.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
export const WALLET_DIR = process.env.WALLET_DIR ? path.resolve(process.env.WALLET_DIR) : path.join(ROOT, 'wallets');

export function loadClusterConfig() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'cluster.json'), 'utf8'));
}

/** Kanoniczna serializacja JSON: posortowane klucze, bez białych znaków. Podpisujemy i hashujemy dokładnie ten tekst. */
export function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort()
    .map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Unikalny identyfikator operacji = SHA-256 kanonicznej treści operacji. */
export const opIdOf = (body) => sha256(canon(body));

export function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ format: 'jwk' }).x, // 32 bajty klucza publicznego, base64url
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
}

export function signBody(body, privateKeyPem) {
  return crypto.sign(null, Buffer.from(canon(body)), crypto.createPrivateKey(privateKeyPem)).toString('base64');
}

/** Weryfikacja podpisu: klucz publiczny bierzemy z pola body.signer. */
export function verifySignature(body, sig) {
  if (typeof sig !== 'string' || typeof body?.signer !== 'string') return false;
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: body.signer }, format: 'jwk' });
    return crypto.verify(null, Buffer.from(canon(body)), key, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

export const short = (s, n = 8) => (s ? String(s).slice(0, n) : '-');
