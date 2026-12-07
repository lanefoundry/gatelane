/**
 * Canary traffic split (P8): route, proxy, samples, stats.
 *
 * - `GET  /v1/canaries/:id/route?key=` — which side serves this key (sticky).
 * - `ALL  /v1/canaries/:id/proxy/*` — forward the request to the candidate or
 *   baseline URL and record the outcome as a sample. Authenticate with
 *   `x-gatelane-token`; `Authorization` and other headers pass through. The
 *   route key comes from `x-gatelane-route-key` (random when absent).
 * - `POST /v1/canaries/:id/samples` — samples from your own gateway or app.
 * - `GET  /v1/canaries/:id/stats` — per-side statistics and the current decision.
 *
 * The cron (`scheduled.ts`) calls `evaluateCanary` to promote or roll back.
 */

import { Hono } from "hono";
import {
  chooseVariant,
  decideCanary,
  parseCanaryRule,
  type CanaryDecision,
  type CanarySample,
  type CanaryVariant,
} from "@lanefoundry/gatelane-engine/canary";
import type { Env } from "./types.js";
import { isInstanceToken } from "./auth.js";

export const canarySplitApi = new Hono<{ Bindings: Env }>();

const ACTIVE = new Set(["pending", "canary", "observing"]);
const MAX_SAMPLES = 50_000;

export interface SplitCanaryRow {
  id: string;
  candidate_ref: string;
  baseline_ref: string | null;
  candidate_url: string | null;
  baseline_url: string | null;
  state: string;
  traffic_percent: number;
  started_at: string;
  observation_ends_at: string | null;
  rule: string | null;
}

function authed(c: { req: { header: (n: string) => string | undefined }; env: Env }, headerName = "Authorization") {
  const raw = c.req.header(headerName);
  const token = headerName === "Authorization" ? raw?.replace(/^Bearer /, "") : raw;
  return isInstanceToken(c.env, token);
}

async function load(db: D1Database, id: string): Promise<SplitCanaryRow | null> {
  return (await db.prepare("SELECT * FROM canary_deployments WHERE id = ?").bind(id).first()) as SplitCanaryRow | null;
}

async function route(row: SplitCanaryRow, key: string) {
  const { variant, bucket } = await chooseVariant({ id: row.id, trafficPercent: row.traffic_percent, state: row.state }, key);
  return {
    canaryId: row.id,
    variant,
    ref: variant === "candidate" ? row.candidate_ref : row.baseline_ref,
    url: variant === "candidate" ? row.candidate_url : row.baseline_url,
    bucket,
    trafficPercent: row.traffic_percent,
    state: row.state,
  };
}

async function insertSamples(db: D1Database, canaryId: string, samples: CanarySample[], source: string) {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    "INSERT INTO canary_samples (canary_id, variant, ok, score, latency_ms, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  await db.batch(
    samples.map((s) =>
      stmt.bind(canaryId, s.variant, s.ok === undefined ? null : s.ok ? 1 : 0, s.score ?? null, s.latencyMs ?? null, source, now),
    ),
  );
}

export async function loadSamples(db: D1Database, canaryId: string): Promise<CanarySample[]> {
  const { results } = await db
    .prepare("SELECT variant, ok, score, latency_ms FROM canary_samples WHERE canary_id = ? ORDER BY id DESC LIMIT ?")
    .bind(canaryId, MAX_SAMPLES)
    .all<{ variant: CanaryVariant; ok: number | null; score: number | null; latency_ms: number | null }>();
  return results.map((r) => ({
    variant: r.variant,
    ...(r.ok === null ? {} : { ok: r.ok === 1 }),
    ...(r.score === null ? {} : { score: r.score }),
    ...(r.latency_ms === null ? {} : { latencyMs: r.latency_ms }),
  }));
}

/** Elapsed share of the observation window. */
export function informationFraction(row: Pick<SplitCanaryRow, "started_at" | "observation_ends_at">, now = Date.now()): number {
  const start = Date.parse(row.started_at);
  const end = row.observation_ends_at ? Date.parse(row.observation_ends_at) : start;
  if (!(end > start)) return 1;
  return Math.max(0, (now - start) / (end - start));
}

/** Compute the decision for a canary with a rule, store it, and apply promote / rollback. */
export async function evaluateCanary(db: D1Database, row: SplitCanaryRow, now = Date.now()): Promise<CanaryDecision> {
  const rule = parseCanaryRule(JSON.parse(row.rule ?? "null"));
  const decision = decideCanary(await loadSamples(db, row.id), rule, informationFraction(row, now));
  const stamp = new Date(now).toISOString();
  const stored = JSON.stringify({ ...decision, at: stamp });
  if (decision.action === "rollback") {
    await db
      .prepare("UPDATE canary_deployments SET state = 'rolled_back', traffic_percent = 0, completed_at = ?, error = ?, last_decision = ? WHERE id = ?")
      .bind(stamp, `Auto-rollback: ${decision.reason}`, stored, row.id)
      .run();
  } else if (decision.action === "promote") {
    await db
      .prepare("UPDATE canary_deployments SET state = 'promoting', traffic_percent = 100, last_decision = ? WHERE id = ?")
      .bind(stored, row.id)
      .run();
  } else {
    await db.prepare("UPDATE canary_deployments SET last_decision = ? WHERE id = ?").bind(stored, row.id).run();
  }
  return decision;
}

canarySplitApi.get("/canaries/:id/route", async (c) => {
  if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
  const row = await load(c.env.DB, c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  const key = c.req.query("key");
  if (!key) return c.json({ error: "key is required (a user, session or request id)" }, 400);
  return c.json(await route(row, key));
});

function parseSample(v: unknown): CanarySample | string {
  if (typeof v !== "object" || v === null) return "each sample must be an object";
  const s = v as Record<string, unknown>;
  if (s["variant"] !== "candidate" && s["variant"] !== "baseline") return 'variant must be "candidate" or "baseline"';
  if (s["ok"] !== undefined && typeof s["ok"] !== "boolean") return "ok must be a boolean";
  if (s["score"] !== undefined && (typeof s["score"] !== "number" || !Number.isFinite(s["score"]))) return "score must be a number";
  const latency = s["latencyMs"] ?? s["latency_ms"];
  if (latency !== undefined && (typeof latency !== "number" || !(latency >= 0))) return "latencyMs must be a number >= 0";
  if (s["ok"] === undefined && s["score"] === undefined && latency === undefined) return "a sample needs ok, score or latencyMs";
  return {
    variant: s["variant"],
    ...(s["ok"] === undefined ? {} : { ok: s["ok"] as boolean }),
    ...(s["score"] === undefined ? {} : { score: s["score"] as number }),
    ...(latency === undefined ? {} : { latencyMs: latency as number }),
  };
}

canarySplitApi.post("/canaries/:id/samples", async (c) => {
  if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
  const row = await load(c.env.DB, c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  if (!ACTIVE.has(row.state)) return c.json({ error: `canary is ${row.state}; samples are no longer accepted` }, 409);
  const body = await c.req.json<unknown>().catch(() => null);
  const list = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray((body as { samples?: unknown }).samples) ? (body as { samples: unknown[] }).samples : body ? [body] : [];
  if (list.length === 0 || list.length > 1000) return c.json({ error: "send 1-1000 samples" }, 400);
  const samples: CanarySample[] = [];
  for (const [i, v] of list.entries()) {
    const s = parseSample(v);
    if (typeof s === "string") return c.json({ error: `samples[${i}]: ${s}` }, 400);
    samples.push(s);
  }
  await insertSamples(c.env.DB, row.id, samples, "api");
  return c.json({ accepted: samples.length });
});

canarySplitApi.get("/canaries/:id/stats", async (c) => {
  if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
  const row = await load(c.env.DB, c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  if (!row.rule) return c.json({ error: "this canary has no statistical rule (created without `rule`)" }, 409);
  const rule = parseCanaryRule(JSON.parse(row.rule));
  const decision = decideCanary(await loadSamples(c.env.DB, row.id), rule, informationFraction(row));
  return c.json({ rule, decision });
});

canarySplitApi.all("/canaries/:id/proxy/*", async (c) => {
  if (!authed(c, "x-gatelane-token")) return c.json({ error: "unauthorized: send x-gatelane-token" }, 401);
  const row = await load(c.env.DB, c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  const key = c.req.header("x-gatelane-route-key") ?? crypto.randomUUID();
  const r = await route(row, key);
  if (!r.url) return c.json({ error: `canary has no ${r.variant}_url to proxy to` }, 409);

  const incoming = new URL(c.req.url);
  const prefix = `/v1/canaries/${encodeURIComponent(row.id)}/proxy`;
  const rest = incoming.pathname.startsWith(prefix) ? incoming.pathname.slice(prefix.length) : "";
  const target = new URL(r.url);
  target.pathname = `${target.pathname.replace(/\/$/, "")}${rest}`;
  target.search = incoming.search;

  const headers = new Headers(c.req.raw.headers);
  for (const h of ["x-gatelane-token", "x-gatelane-route-key", "host", "content-length"]) headers.delete(h);
  const method = c.req.method;
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(target.toString(), {
      method,
      headers,
      ...(method === "GET" || method === "HEAD" ? {} : { body: await c.req.raw.arrayBuffer() }),
    });
  } catch (err) {
    if (ACTIVE.has(row.state)) await insertSamples(c.env.DB, row.id, [{ variant: r.variant, ok: false, latencyMs: Date.now() - started }], "proxy");
    return c.json({ error: `upstream ${r.variant} failed: ${err instanceof Error ? err.message : String(err)}` }, 502);
  }
  const latencyMs = Date.now() - started;
  if (ACTIVE.has(row.state)) await insertSamples(c.env.DB, row.id, [{ variant: r.variant, ok: res.status < 500, latencyMs }], "proxy");
  const out = new Headers(res.headers);
  out.set("x-gatelane-variant", r.variant);
  out.set("x-gatelane-canary", row.id);
  return new Response(res.body, { status: res.status, headers: out });
});
