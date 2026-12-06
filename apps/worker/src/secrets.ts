/**
 * Encryption at rest for credentials the Worker must read back: webhook
 * signing secrets, GitHub tokens, LLM connection API keys.
 *
 * AES-256-GCM with `GATELANE_ENCRYPTION_KEY` (64 hex characters, e.g.
 * `openssl rand -hex 32`). Stored as `v1:<iv b64>:<ciphertext b64>`.
 */
import type { Env } from "./types.js";

export class EncryptionUnavailable extends Error {
  constructor() {
    super("GATELANE_ENCRYPTION_KEY is not set (64 hex characters, e.g. `openssl rand -hex 32`)");
  }
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

async function key(env: Env): Promise<CryptoKey> {
  const hex = env.GATELANE_ENCRYPTION_KEY?.trim() ?? "";
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new EncryptionUnavailable();
  const raw = Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(env: Env, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(env), new TextEncoder().encode(plaintext));
  return `v1:${b64(iv)}:${b64(new Uint8Array(ct))}`;
}

export async function decryptSecret(env: Env, stored: string): Promise<string> {
  const [v, iv, ct] = stored.split(":");
  if (v !== "v1" || !iv || !ct) throw new Error("unknown secret format");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await key(env), unb64(ct));
  return new TextDecoder().decode(pt);
}

/** `abcd…wxyz` style preview for listing a stored credential without revealing it. */
export function maskSecret(s: string): string {
  return s.length <= 8 ? "••••" : `${s.slice(0, 4)}…${s.slice(-4)}`;
}
