/**
 * Authentication and project resolution.
 *
 *   project key   Basic base64(pk-gl-…:sk-gl-…) or Bearer sk-gl-…  → the key's project, project-scoped routes only
 *   capture token GATELANE_CAPTURE_TOKEN (Bearer, or the Basic secret)  → instance-wide; project from the header, else `default`
 *   admin token   GATELANE_ADMIN_TOKEN                                  → instance-wide; may also manage projects and keys
 *
 * Instance-wide tokens pick a project with the `X-Gatelane-Project` header or
 * the `projectId` query parameter. Instance-wide routes (the gate features)
 * use `requireToken`, which refuses project keys, so a project key never
 * reaches another project's data.
 */
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "./types.js";

export type AuthKind = "admin" | "capture" | "project";
export type AppEnv = { Bindings: Env; Variables: { projectId: string; authKind: AuthKind } };

export const DEFAULT_PROJECT = "default";
export const PROJECT_HEADER = "X-Gatelane-Project";

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Public key (Basic only) and secret from an Authorization header. */
export function parseAuthHeader(header: string | undefined): { publicKey?: string; secret: string } | undefined {
  if (!header) return undefined;
  const [scheme, value] = header.split(" ", 2);
  if (!value) return undefined;
  if (scheme?.toLowerCase() === "bearer") return { secret: value.trim() };
  if (scheme?.toLowerCase() === "basic") {
    try {
      const decoded = atob(value.trim());
      const idx = decoded.indexOf(":");
      if (idx === -1) return undefined;
      return { publicKey: decoded.slice(0, idx) || undefined, secret: decoded.slice(idx + 1) };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function tokenFromAuthHeader(header: string | undefined): string | undefined {
  return parseAuthHeader(header)?.secret;
}

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isAdminToken(env: Env, got: string | undefined): boolean {
  const admin = env.GATELANE_ADMIN_TOKEN;
  return !!admin && !!got && safeEqual(got, admin);
}

/** True when the request carries GATELANE_ADMIN_TOKEN (Bearer, or the Basic auth secret). */
export function isAdminRequest(env: Env, authorization: string | undefined): boolean {
  return isAdminToken(env, tokenFromAuthHeader(authorization));
}

/**
 * True for GATELANE_CAPTURE_TOKEN or GATELANE_ADMIN_TOKEN. For the gate routes
 * that read a raw token (`/v1/capture`, the canary endpoints) rather than going
 * through `requireToken`; project keys never match.
 */
export function isInstanceToken(env: Env, token: string | undefined): boolean {
  if (!token) return false;
  if (isAdminToken(env, token)) return true;
  return !!env.GATELANE_CAPTURE_TOKEN && safeEqual(token, env.GATELANE_CAPTURE_TOKEN);
}

type Resolved = { kind: AuthKind; projectId: string } | { error: string; status: 401 | 404 };

const LAST_USED_EVERY_MS = 3600_000;

export async function resolveAuth(c: Context<AppEnv>): Promise<Resolved> {
  const creds = parseAuthHeader(c.req.header("Authorization"));
  if (!creds?.secret) return { error: "unauthorized", status: 401 };
  const env = c.env;

  let kind: AuthKind | undefined;
  if (isAdminToken(env, creds.secret)) kind = "admin";
  else if (env.GATELANE_CAPTURE_TOKEN && safeEqual(creds.secret, env.GATELANE_CAPTURE_TOKEN)) kind = "capture";

  if (kind) {
    const wanted = c.req.header(PROJECT_HEADER) ?? c.req.query("projectId") ?? DEFAULT_PROJECT;
    if (wanted !== DEFAULT_PROJECT) {
      const p = await env.DB.prepare("SELECT id FROM projects WHERE id = ?").bind(wanted).first();
      if (!p) return { error: `project "${wanted}" not found`, status: 404 };
    }
    return { kind, projectId: wanted };
  }

  const key = await env.DB.prepare(
    "SELECT id, project_id, public_key, last_used_at FROM api_keys WHERE secret_hash = ? AND revoked_at IS NULL",
  ).bind(await sha256Hex(creds.secret)).first<{ id: string; project_id: string; public_key: string; last_used_at: string | null }>();
  if (!key || (creds.publicKey !== undefined && creds.publicKey !== key.public_key)) return { error: "unauthorized", status: 401 };
  if (!key.last_used_at || Date.now() - Date.parse(key.last_used_at) > LAST_USED_EVERY_MS) {
    await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(new Date().toISOString(), key.id).run();
  }
  return { kind: "project", projectId: key.project_id };
}

function guard(accept: (k: AuthKind) => boolean): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const r = await resolveAuth(c);
    if ("error" in r) return c.json({ error: r.error }, r.status);
    if (!accept(r.kind)) {
      return c.json(
        { error: r.kind === "project" ? "this endpoint is not available to project API keys" : "only the admin token may do this" },
        403,
      );
    }
    c.set("projectId", r.projectId);
    c.set("authKind", r.kind);
    await next();
  };
}

/** Project keys, the capture token and the admin token: routes whose data is scoped to a project. */
export const requireProject = guard(() => true);
/** Capture or admin token only: instance-wide routes. */
export const requireToken = guard((k) => k !== "project");
/** Admin token only. */
export const requireAdmin = guard((k) => k === "admin");

/** The request's project (set by the guards above). */
export const projectOf = (c: Context): string => (c.get("projectId") as string | undefined) ?? DEFAULT_PROJECT;
