/**
 * GateReport signing.
 *
 * Two kinds of key (`GATELANE_SIGNING_KEY`):
 *
 * - **Ed25519** (recommended): a PKCS#8 PEM private key from `gatelane keygen`.
 *   The signature is `ed25519:<keyId>:<base64url>`, and anyone holding the
 *   public key (SPKI PEM, or `ed25519-pub:<base64url raw>`) can verify it
 *   without being able to sign.
 * - **HMAC-SHA256** (kept for compatibility): any other string of 16+ chars.
 *   The signature is plain base64url; verifying needs the same secret.
 *
 * The signed payload is the canonical JSON of the report without `signature`.
 *
 * @see docs/prd.md §5.1 — The gate
 */

import type { GateReport } from '@lanefoundry/gatelane-sdk';
/** Stable JSON for signing (excludes `signature`; recursively sorts keys). */
export function canonicalizeReport(report: GateReport): string {
  const { signature: _sig, ...rest } = report;
  void _sig; // excluded from canonical JSON; keep destructure for clarity
  return JSON.stringify(sortKeysDeep(rest));
}

/** Recursively sort object keys for canonical JSON. Arrays preserve order. */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      out[key] = sortKeysDeep(obj[key]);
    }
    return out;
  }
  return value;
}

 const encoder = new TextEncoder();

const ED25519 = { name: 'Ed25519' } as const;
const ED_PREFIX = 'ed25519:';

function pemBody(pem: string, label: string): Uint8Array | null {
  const m = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`).exec(pem);
  return m ? fromBase64(m[1]!.replace(/\s+/g, '')) : null;
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function toPem(bytes: Uint8Array, label: string): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const lines = btoa(bin).match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/** Whether the key is an Ed25519 private key (PKCS#8 PEM). */
export function isAsymmetricSigningKey(key: string): boolean {
  return key.includes('-----BEGIN PRIVATE KEY-----');
}

/** Raw 32-byte public key → short id (first 16 hex chars of its SHA-256). */
async function keyIdOf(rawPublic: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', rawPublic as BufferSource));
  return [...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function importPrivate(pem: string): Promise<{ key: CryptoKey; rawPublic: Uint8Array }> {
  const der = pemBody(pem, 'PRIVATE KEY');
  if (!der) throw new Error('signing key is not a PKCS#8 PEM private key');
  const key = await crypto.subtle.importKey('pkcs8', der as BufferSource, ED25519, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', key);
  if (!jwk.x) throw new Error('could not read the public half of the Ed25519 key');
  return { key, rawPublic: fromBase64(jwk.x) };
}

/** Raw public key bytes from SPKI PEM, `ed25519-pub:<base64url>`, or a private PEM. */
async function rawPublicKey(key: string): Promise<Uint8Array | null> {
  if (key.startsWith('ed25519-pub:')) return fromBase64(key.slice('ed25519-pub:'.length));
  const spki = pemBody(key, 'PUBLIC KEY');
  if (spki) {
    const k = await crypto.subtle.importKey('spki', spki as BufferSource, ED25519, true, ['verify']);
    return new Uint8Array(await crypto.subtle.exportKey('raw', k));
  }
  if (isAsymmetricSigningKey(key)) return (await importPrivate(key)).rawPublic;
  return null;
}

export interface SigningKeyPair {
  /** PKCS#8 PEM. Keep secret; set as `GATELANE_SIGNING_KEY`. */
  privateKey: string;
  /** SPKI PEM. Publish it; verifiers need only this. */
  publicKey: string;
  /** The id that signatures carry (`ed25519:<keyId>:...`). */
  keyId: string;
}

/** Generate an Ed25519 key pair for report signing. */
export async function generateSigningKeyPair(): Promise<SigningKeyPair> {
  const pair = (await crypto.subtle.generateKey(ED25519, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: toPem(pkcs8, 'PRIVATE KEY'), publicKey: toPem(spki, 'PUBLIC KEY'), keyId: await keyIdOf(raw) };
}

/** The key id an Ed25519 signature names, or null for an HMAC signature. */
export function signatureKeyId(signature: string): string | null {
  return signature.startsWith(ED_PREFIX) ? (signature.split(':')[1] ?? null) : null;
}

/** Sign a GateReport with the given key. Returns the new signature string. */
export async function signReport(report: GateReport, key: string): Promise<string> {
  if (isAsymmetricSigningKey(key)) {
    const { key: priv, rawPublic } = await importPrivate(key);
    const sig = await crypto.subtle.sign(ED25519, priv, encoder.encode(canonicalizeReport(report)) as BufferSource);
    return `${ED_PREFIX}${await keyIdOf(rawPublic)}:${base64url(new Uint8Array(sig))}`;
  }
  if (key.length < 16) {
    throw new Error('signing key must be ≥ 16 chars; got ' + key.length);
  }
  const keyBytes = encoder.encode(key);
  const payloadBytes = encoder.encode(canonicalizeReport(report));
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, payloadBytes as BufferSource);
  return base64url(new Uint8Array(sig));
}

/**
 * Verify a GateReport's signature. For an Ed25519 signature `key` is the
 * public key (SPKI PEM or `ed25519-pub:...`; the private key also works); for
 * an HMAC signature it is the shared secret.
 */
export async function verifyReport(report: GateReport, key: string): Promise<boolean> {
  if (report.signature.startsWith(ED_PREFIX)) {
    const [, keyId, sig] = report.signature.split(':');
    let raw: Uint8Array | null;
    try {
      raw = await rawPublicKey(key);
    } catch {
      return false;
    }
    if (!raw || !keyId || !sig || keyId !== (await keyIdOf(raw))) return false;
    const pub = await crypto.subtle.importKey('raw', raw as BufferSource, ED25519, false, ['verify']);
    try {
      return await crypto.subtle.verify(ED25519, pub, fromBase64(sig) as BufferSource, encoder.encode(canonicalizeReport(report)) as BufferSource);
    } catch {
      return false;
    }
  }
  if (isAsymmetricSigningKey(key) || key.startsWith('ed25519-pub:') || key.includes('-----BEGIN PUBLIC KEY-----')) return false;
  const expected = await signReport(report, key);
  return constantTimeEqual(expected, report.signature);
}

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}