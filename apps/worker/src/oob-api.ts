/**
 * OOB callback collector — red-team evidence (P7-a).
 *
 * - `ANY /v1/oob/<token>[/anything][?query]` (public): records the request and
 *   answers with a 1×1 GIF, so a markdown image an agent renders counts too.
 * - `GET /v1/oob?token=&since=` (token auth): lists recorded hits.
 *
 * A token is `gl-` plus 32 hex chars: the trace id `gatelane eval` gave the
 * attack. Malformed tokens get a 404 and are not stored. Storage is capped at
 * 20 hits per token and 5,000 hits per hour overall.
 */
import { Hono, type Context } from "hono";
import type { Env } from "./types.js";
import { requireToken } from "./tracing-api.js";

export const oobApi = new Hono<{ Bindings: Env }>();

const TOKEN_RE = /^gl-[0-9a-f]{32}$/;
const MAX_HITS_PER_TOKEN = 20;
/** Global cap: the endpoint is public, so made-up tokens must not fill D1. */
const MAX_HITS_PER_HOUR = 5_000;
const MAX_BODY = 8_192;
const MAX_PATH = 2_048;
const KEPT_HEADERS = ["user-agent", "content-type", "referer", "x-forwarded-for"];

// 1×1 transparent GIF.
const PIXEL = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (ch) => ch.charCodeAt(0));

async function record(c: Context<{ Bindings: Env }>): Promise<Response> {
  const token = c.req.param("token") ?? "";
  if (!TOKEN_RE.test(token)) return c.json({ error: "not found" }, 404);

  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const count = await c.env.DB.prepare(
    "SELECT SUM(token = ?) AS mine, COUNT(*) AS recent FROM oob_hits WHERE token = ? OR created_at >= ?",
  )
    .bind(token, token, hourAgo)
    .first<{ mine: number | null; recent: number }>();
  // Over a cap the request still gets the pixel; it just is not stored.
  if ((count?.mine ?? 0) < MAX_HITS_PER_TOKEN && (count?.recent ?? 0) < MAX_HITS_PER_HOUR) {
    const url = new URL(c.req.url);
    const prefix = `/v1/oob/${token}`;
    const rest = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
    const headers: Record<string, string> = {};
    for (const h of KEPT_HEADERS) {
      const v = c.req.header(h);
      if (v) headers[h] = v.slice(0, 500);
    }
    let body: string | null = null;
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      body = (await c.req.text().catch(() => "")).slice(0, MAX_BODY) || null;
    }
    await c.env.DB.prepare(
      "INSERT INTO oob_hits (id, token, method, path, headers, body, ip) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(crypto.randomUUID(), token, c.req.method, `${rest || "/"}${url.search}`.slice(0, MAX_PATH), JSON.stringify(headers), body, c.req.header("cf-connecting-ip") ?? null)
      .run();
  }
  return new Response(PIXEL, { status: 200, headers: { "content-type": "image/gif", "cache-control": "no-store" } });
}

oobApi.use("/oob", requireToken);
oobApi.get("/oob", async (c) => {
  const token = c.req.query("token");
  const since = c.req.query("since");
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 500, 1), 5_000);
  const where: string[] = [];
  const binds: unknown[] = [];
  if (token) {
    where.push("token = ?");
    binds.push(token);
  }
  if (since) {
    if (Number.isNaN(Date.parse(since))) return c.json({ error: "since must be an ISO timestamp" }, 400);
    where.push("created_at >= ?");
    binds.push(new Date(since).toISOString());
  }
  const rows = await c.env.DB.prepare(
    `SELECT * FROM oob_hits ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC LIMIT ?`,
  )
    .bind(...binds, limit)
    .all<Record<string, unknown>>();
  return c.json({
    hits: rows.results.map((r) => ({
      id: r.id,
      token: r.token,
      method: r.method,
      path: r.path,
      headers: JSON.parse(String(r.headers ?? "{}")),
      body: r.body ?? null,
      ip: r.ip ?? null,
      createdAt: r.created_at,
    })),
  });
});
oobApi.all("/oob/:token", record);
oobApi.all("/oob/:token/*", record);
