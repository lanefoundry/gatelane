/**
 * Alerts (P9). A rule is one Metrics API v2 aggregate (no dimensions) over the
 * last `windowMinutes`, compared with a threshold. The cron trigger evaluates
 * every enabled rule; a change of state (ok → firing, firing → ok) notifies
 * the rule's channel. A rule that fires again within `cooldownMinutes` of its
 * last notification stays quiet.
 *
 *   GET    /v1/alerts
 *   POST   /v1/alerts                  { name, query, windowMinutes, operator, threshold, channel, url, secret?, cooldownMinutes?, enabled? }
 *   GET    /v1/alerts/:id
 *   PATCH  /v1/alerts/:id
 *   DELETE /v1/alerts/:id
 *   POST   /v1/alerts/:id/test         send a test notification
 *   GET    /v1/alerts/:id/events
 *   POST   /v1/alerts/evaluate         evaluate every enabled rule now
 *
 * channel "slack": `url` is a Slack incoming-webhook URL; the message is `{ text }`.
 * channel "webhook": JSON POST signed like prompt webhooks
 * (`x-gatelane-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`).
 * URLs and secrets are stored encrypted (GATELANE_ENCRYPTION_KEY).
 */
import { Hono } from "hono";
import type { Env } from "./types.js";
import { projectOf, requireProject, type AppEnv } from "./auth.js";
import { ValidationError } from "./tracing-store.js";
import { parseQuery, runMetricsQuery, type MetricsQuery } from "./metrics-v2.js";
import { decryptSecret, encryptSecret, EncryptionUnavailable } from "./secrets.js";
import { signatureHeader } from "./prompt-automations.js";

type Row = Record<string, unknown>;
const OPERATORS = [">", ">=", "<", "<="] as const;
type Operator = (typeof OPERATORS)[number];
const CHANNELS = ["slack", "webhook"] as const;
const MAX_ATTEMPTS = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type AlertQuery = Omit<MetricsQuery, "fromTimestamp" | "toTimestamp">;

function checkQuery(raw: unknown): AlertQuery {
  let q: MetricsQuery;
  try {
    q = parseQuery(raw, false);
  } catch (e) {
    throw new ValidationError(`query: ${(e as Error).message}`);
  }
  if (q.dimensions?.length) throw new ValidationError("query: an alert compares one value, so it takes no dimensions");
  if (q.timeDimension) throw new ValidationError("query: an alert takes no timeDimension");
  if (q.metrics.length !== 1) throw new ValidationError("query: an alert takes exactly one metric");
  if (q.metrics[0]!.aggregation === "histogram") throw new ValidationError("query: histogram cannot be compared with a threshold");
  const { fromTimestamp: _f, toTimestamp: _t, orderBy: _o, config: _c, ...rest } = q;
  return rest;
}

function checkUrl(u: unknown, channel: string): string {
  if (typeof u !== "string") throw new ValidationError("url is required");
  let parsed: URL;
  try { parsed = new URL(u); } catch { throw new ValidationError("url must be an absolute URL"); }
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new ValidationError("url must use https");
  }
  if (channel === "slack" && parsed.protocol === "https:" && parsed.hostname !== "hooks.slack.com") {
    throw new ValidationError("a slack url must be an incoming webhook on hooks.slack.com");
  }
  return u;
}

const displayUrl = (u: string) => {
  const p = new URL(u);
  return `${p.protocol}//${p.host}/…`;
};

function toAlert(r: Row) {
  return {
    id: r.id, name: r.name, enabled: r.enabled === 1, query: JSON.parse(String(r.query)) as AlertQuery,
    windowMinutes: r.window_minutes, operator: r.operator, threshold: r.threshold, channel: r.channel,
    displayUrl: r.display_url, hasSecret: r.secret_enc !== null, cooldownMinutes: r.cooldown_minutes,
    state: r.state, lastValue: r.last_value, lastEvaluatedAt: r.last_evaluated_at, lastNotifiedAt: r.last_notified_at,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
export type Alert = ReturnType<typeof toAlert>;

const compare = (v: number, op: Operator, t: number) => (op === ">" ? v > t : op === ">=" ? v >= t : op === "<" ? v < t : v <= t);
const metricKey = (q: AlertQuery) => `${q.metrics[0]!.aggregation}_${q.metrics[0]!.measure}`;

/** The rule's current value over its window, or null when there is nothing to aggregate. */
export async function alertValue(env: Env, r: Row, now: Date): Promise<number | null> {
  const q = JSON.parse(String(r.query)) as AlertQuery;
  const from = new Date(now.getTime() - Number(r.window_minutes) * 60e3).toISOString();
  const { data } = await runMetricsQuery(env, String(r.project_id ?? "default"), { ...q, fromTimestamp: from, toTimestamp: now.toISOString() });
  const v = data[0]?.[metricKey(q)];
  return typeof v === "number" && Number.isFinite(v) ? v : q.metrics[0]!.measure === "count" ? 0 : null;
}

function message(a: Alert, status: "firing" | "resolved" | "test", value: number | null, at: string, projectId: string) {
  const m = a.query.metrics[0]!;
  const what = `${m.aggregation}(${m.measure}) on ${a.query.view} over ${a.windowMinutes} min`;
  const v = value === null ? "no data" : String(Math.round(value * 1e6) / 1e6);
  const head = status === "firing" ? "🔴 FIRING" : status === "resolved" ? "✅ RESOLVED" : "🧪 TEST";
  return {
    text: `${head} gatelane alert "${a.name}": ${what} = ${v} (threshold ${a.operator} ${a.threshold})`,
    payload: {
      type: `alert.${status}`, projectId, alert: { id: a.id, name: a.name }, status, value, threshold: a.threshold,
      operator: a.operator, windowMinutes: a.windowMinutes, query: a.query, evaluatedAt: at,
    },
  };
}

async function deliver(env: Env, r: Row, status: "firing" | "resolved" | "test", value: number | null, at: string) {
  const a = toAlert(r);
  const { text, payload } = message(a, status, value, at, String(r.project_id ?? "default"));
  const base = Number(env.GATELANE_WEBHOOK_BACKOFF_MS ?? 1000);
  let attempts = 0;
  let httpStatus: number | null = null;
  let error: string | null = null;
  let url = "";
  let secret = "";
  try {
    url = await decryptSecret(env, String(r.url_enc));
    if (r.secret_enc) secret = await decryptSecret(env, String(r.secret_enc));
  } catch (e) {
    error = `cannot decrypt the stored url: ${String((e as Error).message ?? e)}`;
  }
  while (url && attempts < MAX_ATTEMPTS) {
    if (attempts > 0) await sleep(base * 4 ** (attempts - 1));
    attempts++;
    try {
      const body = JSON.stringify(a.channel === "slack" ? { text } : payload);
      const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "gatelane/1.0" };
      if (a.channel === "webhook" && secret) headers["x-gatelane-signature"] = await signatureHeader(secret, body, Math.floor(Date.now() / 1000));
      const res = await fetch(url, { method: "POST", headers, body });
      httpStatus = res.status;
      if (res.ok) { error = null; break; }
      error = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
      if (res.status < 500 && res.status !== 408 && res.status !== 429) break;
    } catch (e) {
      httpStatus = null;
      error = String((e as Error).message ?? e).slice(0, 300);
    }
  }
  await env.DB.prepare(
    "INSERT INTO alert_events (id, rule_id, status, value, threshold, delivery, http_status, attempts, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), a.id, status, value, a.threshold, error ? "error" : "success", httpStatus, attempts, error).run();
  return { delivered: !error, httpStatus, error };
}

/** Evaluate every enabled rule (cron trigger). One failing rule does not stop the others. */
export async function evaluateAlerts(env: Env, now = new Date(), projectId?: string) {
  const { results } = projectId
    ? await env.DB.prepare("SELECT * FROM alert_rules WHERE enabled = 1 AND project_id = ?").bind(projectId).all<Row>()
    : await env.DB.prepare("SELECT * FROM alert_rules WHERE enabled = 1").all<Row>();
  const out: { id: string; value: number | null; state: string; notified: string | null }[] = [];
  for (const r of results) {
    try {
      const at = now.toISOString();
      const value = await alertValue(env, r, now);
      // No data keeps the current state: an empty window is not evidence either way.
      const firing = value === null ? r.state === "firing" : compare(value, r.operator as Operator, Number(r.threshold));
      const next = firing ? "firing" : "ok";
      let notified: string | null = null;
      let lastNotified = (r.last_notified_at as string | null) ?? null;
      if (next !== r.state) {
        const cooling = next === "firing" && lastNotified !== null && now.getTime() - Date.parse(lastNotified) < Number(r.cooldown_minutes) * 60e3;
        if (!cooling) {
          const status = next === "firing" ? "firing" : "resolved";
          await deliver(env, r, status, value, at);
          notified = status;
          lastNotified = at;
        }
      }
      await env.DB.prepare("UPDATE alert_rules SET state = ?, last_value = ?, last_evaluated_at = ?, last_notified_at = ? WHERE id = ?")
        .bind(next, value, at, lastNotified, r.id).run();
      out.push({ id: String(r.id), value, state: next, notified });
    } catch (e) {
      console.error(`alert ${String(r.id)} failed`, e);
    }
  }
  return out;
}

// --- API ------------------------------------------------------------------------------

export const alertsApi = new Hono<AppEnv>();
alertsApi.use("/alerts", requireProject);
alertsApi.use("/alerts/*", requireProject);

const ruleOf = (c: { env: Env; req: { param: (k: string) => string } }, projectId: string) =>
  c.env.DB.prepare("SELECT * FROM alert_rules WHERE id = ? AND project_id = ?").bind(c.req.param("id"), projectId).first<Row>();
alertsApi.onError((err, c) => {
  if (err instanceof ValidationError || err instanceof SyntaxError) return c.json({ error: err.message }, 400);
  if (err instanceof EncryptionUnavailable) return c.json({ error: err.message }, 503);
  throw err;
});

function numberIn(v: unknown, name: string, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ValidationError(`${name} must be an integer ${min}-${max}`);
  return n;
}

alertsApi.get("/alerts", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM alert_rules WHERE project_id = ? ORDER BY created_at DESC").bind(projectOf(c)).all<Row>();
  return c.json({ alerts: results.map(toAlert) });
});

alertsApi.post("/alerts/evaluate", async (c) => c.json({ results: await evaluateAlerts(c.env, new Date(), projectOf(c)) }));

alertsApi.post("/alerts", async (c) => {
  const b = await c.req.json<Row>();
  if (typeof b.name !== "string" || !b.name.trim()) throw new ValidationError("name is required");
  const query = checkQuery(b.query);
  const windowMinutes = numberIn(b.windowMinutes, "windowMinutes", 1, 10080);
  if (!OPERATORS.includes(b.operator as Operator)) throw new ValidationError(`operator must be one of ${OPERATORS.join(" ")}`);
  if (typeof b.threshold !== "number" || !Number.isFinite(b.threshold)) throw new ValidationError("threshold must be a number");
  if (!CHANNELS.includes(b.channel as (typeof CHANNELS)[number])) throw new ValidationError(`channel must be one of ${CHANNELS.join(", ")}`);
  const url = checkUrl(b.url, String(b.channel));
  if (b.secret !== undefined && (typeof b.secret !== "string" || b.secret.length < 16)) throw new ValidationError("secret must be at least 16 characters");
  const cooldown = b.cooldownMinutes === undefined ? 60 : numberIn(b.cooldownMinutes, "cooldownMinutes", 0, 10080);
  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    `INSERT INTO alert_rules (id, name, enabled, query, window_minutes, operator, threshold, channel, url_enc, display_url, secret_enc, cooldown_minutes, project_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id, b.name.trim(), b.enabled === false ? 0 : 1, JSON.stringify(query), windowMinutes, b.operator, b.threshold, b.channel,
    await encryptSecret(c.env, url), displayUrl(url), typeof b.secret === "string" ? await encryptSecret(c.env, b.secret) : null, cooldown, projectOf(c),
  ).run();
  return c.json(toAlert((await c.env.DB.prepare("SELECT * FROM alert_rules WHERE id = ?").bind(id).first<Row>())!), 201);
});

alertsApi.get("/alerts/:id", async (c) => {
  const r = await ruleOf(c, projectOf(c));
  return r ? c.json(toAlert(r)) : c.json({ error: "alert not found" }, 404);
});

alertsApi.patch("/alerts/:id", async (c) => {
  const r = await ruleOf(c, projectOf(c));
  if (!r) return c.json({ error: "alert not found" }, 404);
  const b = await c.req.json<Row>();
  const set: string[] = [];
  const vals: unknown[] = [];
  const put = (col: string, v: unknown) => { set.push(`${col} = ?`); vals.push(v); };
  if (b.name !== undefined) {
    if (typeof b.name !== "string" || !b.name.trim()) throw new ValidationError("name must be a non-empty string");
    put("name", b.name.trim());
  }
  if (b.enabled !== undefined) put("enabled", b.enabled ? 1 : 0);
  if (b.query !== undefined) put("query", JSON.stringify(checkQuery(b.query)));
  if (b.windowMinutes !== undefined) put("window_minutes", numberIn(b.windowMinutes, "windowMinutes", 1, 10080));
  if (b.operator !== undefined) {
    if (!OPERATORS.includes(b.operator as Operator)) throw new ValidationError(`operator must be one of ${OPERATORS.join(" ")}`);
    put("operator", b.operator);
  }
  if (b.threshold !== undefined) {
    if (typeof b.threshold !== "number" || !Number.isFinite(b.threshold)) throw new ValidationError("threshold must be a number");
    put("threshold", b.threshold);
  }
  const channel = b.channel === undefined ? String(r.channel) : String(b.channel);
  if (!CHANNELS.includes(channel as (typeof CHANNELS)[number])) throw new ValidationError(`channel must be one of ${CHANNELS.join(", ")}`);
  if (b.channel !== undefined && b.url === undefined) throw new ValidationError("changing channel needs a new url");
  if (b.channel !== undefined) put("channel", channel);
  if (b.url !== undefined) {
    const url = checkUrl(b.url, channel);
    put("url_enc", await encryptSecret(c.env, url));
    put("display_url", displayUrl(url));
  }
  if (b.secret !== undefined) {
    if (b.secret !== null && (typeof b.secret !== "string" || b.secret.length < 16)) throw new ValidationError("secret must be at least 16 characters");
    put("secret_enc", b.secret === null ? null : await encryptSecret(c.env, b.secret));
  }
  if (b.cooldownMinutes !== undefined) put("cooldown_minutes", numberIn(b.cooldownMinutes, "cooldownMinutes", 0, 10080));
  if (set.length) {
    await c.env.DB.prepare(`UPDATE alert_rules SET ${set.join(", ")}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`)
      .bind(...vals, r.id).run();
  }
  return c.json(toAlert((await c.env.DB.prepare("SELECT * FROM alert_rules WHERE id = ?").bind(r.id).first<Row>())!));
});

alertsApi.delete("/alerts/:id", async (c) => {
  const r = await ruleOf(c, projectOf(c));
  if (!r) return c.body(null, 204);
  await c.env.DB.prepare("DELETE FROM alert_events WHERE rule_id = ?").bind(r.id).run();
  await c.env.DB.prepare("DELETE FROM alert_rules WHERE id = ?").bind(r.id).run();
  return c.body(null, 204);
});

alertsApi.post("/alerts/:id/test", async (c) => {
  const r = await ruleOf(c, projectOf(c));
  if (!r) return c.json({ error: "alert not found" }, 404);
  const now = new Date();
  return c.json(await deliver(c.env, r, "test", await alertValue(c.env, r, now), now.toISOString()));
});

alertsApi.get("/alerts/:id/events", async (c) => {
  const r = await ruleOf(c, projectOf(c));
  if (!r) return c.json({ error: "alert not found" }, 404);
  const { results } = await c.env.DB.prepare("SELECT * FROM alert_events WHERE rule_id = ? ORDER BY created_at DESC LIMIT 100")
    .bind(r.id).all<Row>();
  return c.json({
    events: results.map((e) => ({
      id: e.id, status: e.status, value: e.value, threshold: e.threshold, delivery: e.delivery,
      httpStatus: e.http_status, attempts: e.attempts, error: e.error, createdAt: e.created_at,
    })),
  });
});
