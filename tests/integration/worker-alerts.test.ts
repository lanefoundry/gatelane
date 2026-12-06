import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import worker from "../../apps/worker/src/worker.js";
import { evaluateAlerts } from "../../apps/worker/src/alerts.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
const SLACK = "https://hooks.slack.com/services/T000/B000/gl-canary-fake-key-0001";
const HOOK = "https://alerts.example.com/hook";
const SECRET = "gl-canary-fake-secret-0001";
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };
let sent: { url: string; headers: Record<string, string>; body: Json }[];
let status = 200;

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {}, GATELANE_CAPTURE_TOKEN: TOKEN,
    GATELANE_ENCRYPTION_KEY: "d".repeat(64), GATELANE_WEBHOOK_BACKOFF_MS: "1",
  };
  sent = [];
  status = 200;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("http://local")) return realFetch(input, init);
    sent.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) });
    return new Response(status === 200 ? "ok" : "boom", { status });
  });
});
afterEach(() => vi.restoreAllMocks());

async function call(method: string, path: string, body?: unknown) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}

const errorGen = (id: string, at: string) => ({
  id: `e-${id}`, type: "generation-create",
  body: { id, traceId: "t1", name: "llm", model: "gpt-5", startTime: at, level: "ERROR", costDetails: { total: 0.5 } },
});

const errorRule = (extra: Json = {}) => ({
  name: "LLM errors", windowMinutes: 10, operator: ">=", threshold: 2, channel: "slack", url: SLACK,
  query: { view: "observations", metrics: [{ measure: "count", aggregation: "count" }], filters: [{ column: "level", operator: "=", value: "ERROR", type: "string" }] },
  ...extra,
});

describe("alerts", () => {
  it("fires once on crossing the threshold, resolves when it clears, and respects the cooldown", async () => {
    const created = await call("POST", "/v1/alerts", errorRule({ cooldownMinutes: 30 }));
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ state: "ok", displayUrl: "https://hooks.slack.com/…", enabled: true });
    expect(JSON.stringify(created.json)).not.toContain("gl-canary-fake-key-0001");
    const stored = await env.DB.prepare("SELECT url_enc FROM alert_rules").first<{ url_enc: string }>();
    expect(stored!.url_enc).not.toContain("hooks.slack.com");

    await call("POST", "/v1/ingestion", { batch: [errorGen("g1", "2026-12-06T10:01:00.000Z"), errorGen("g2", "2026-12-06T10:02:00.000Z")] });
    const t = (m: number) => new Date(Date.parse("2026-12-06T10:00:00.000Z") + m * 60e3);

    expect((await evaluateAlerts(env as never, t(5)))[0]).toMatchObject({ value: 2, state: "firing", notified: "firing" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(SLACK);
    expect(sent[0]!.body.text).toMatch(/FIRING gatelane alert "LLM errors": count\(count\) on observations over 10 min = 2 \(threshold >= 2\)/);

    expect((await evaluateAlerts(env as never, t(6)))[0]).toMatchObject({ state: "firing", notified: null });
    expect(sent).toHaveLength(1);

    expect((await evaluateAlerts(env as never, t(20)))[0]).toMatchObject({ value: 0, state: "ok", notified: "resolved" });
    expect(sent[1]!.body.text).toMatch(/RESOLVED/);

    // Fires again within the 30 min cooldown of the last notification: state changes, no message.
    await call("POST", "/v1/ingestion", { batch: [errorGen("g3", "2026-12-06T10:21:00.000Z"), errorGen("g4", "2026-12-06T10:22:00.000Z")] });
    expect((await evaluateAlerts(env as never, t(25)))[0]).toMatchObject({ state: "firing", notified: null });
    expect(sent).toHaveLength(2);

    const events = (await call("GET", `/v1/alerts/${created.json.id}/events`)).json.events;
    expect(events.map((e: Json) => e.status)).toEqual(["resolved", "firing"]);
    expect(events[0]).toMatchObject({ delivery: "success", httpStatus: 200, attempts: 1 });
  });

  it("signs generic webhooks, retries 5xx and records the failure", async () => {
    const created = await call("POST", "/v1/alerts", errorRule({
      name: "Cost", channel: "webhook", url: HOOK, secret: SECRET, operator: ">", threshold: 0.4,
      query: { view: "observations", metrics: [{ measure: "totalCost", aggregation: "sum" }] },
    }));
    expect(created.json).toMatchObject({ hasSecret: true, displayUrl: "https://alerts.example.com/…" });
    await call("POST", "/v1/ingestion", { batch: [errorGen("g1", "2026-12-06T10:01:00.000Z")] });
    await evaluateAlerts(env as never, new Date("2026-12-06T10:05:00.000Z"));
    const msg = sent[0]!;
    expect(msg.body).toMatchObject({ type: "alert.firing", alert: { name: "Cost" }, value: 0.5, threshold: 0.4, operator: ">" });
    const [, tPart, vPart] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(msg.headers["x-gatelane-signature"]!)!;
    expect(vPart).toBe(createHmac("sha256", SECRET).update(`${tPart}.${JSON.stringify(msg.body)}`).digest("hex"));

    status = 503;
    const test = await call("POST", `/v1/alerts/${created.json.id}/test`);
    expect(test.json).toMatchObject({ delivered: false, httpStatus: 503 });
    expect(sent).toHaveLength(4);
    expect(sent[3]!.body.type).toBe("alert.test");
    const ev = (await call("GET", `/v1/alerts/${created.json.id}/events`)).json.events[0];
    expect(ev).toMatchObject({ status: "test", delivery: "error", attempts: 3 });
  });

  it("keeps the state on an empty window and skips disabled rules", async () => {
    const avg = await call("POST", "/v1/alerts", errorRule({ query: { view: "observations", metrics: [{ measure: "latency", aggregation: "avg" }] }, operator: ">", threshold: 1 }));
    await env.DB.prepare("UPDATE alert_rules SET state = 'firing' WHERE id = ?").bind(avg.json.id).run();
    expect((await evaluateAlerts(env as never, new Date("2026-12-06T10:00:00.000Z")))[0]).toMatchObject({ value: null, state: "firing", notified: null });
    await call("PATCH", `/v1/alerts/${avg.json.id}`, { enabled: false });
    expect(await evaluateAlerts(env as never)).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("validates rules", async () => {
    const bad = async (b: Json) => (await call("POST", "/v1/alerts", { ...errorRule(), ...b })).json.error;
    expect(await bad({ url: "https://evil.example.com/x" })).toMatch(/hooks\.slack\.com/);
    expect(await bad({ url: "http://alerts.example.com/x", channel: "webhook" })).toMatch(/https/);
    expect(await bad({ operator: "==" })).toMatch(/operator/);
    expect(await bad({ query: { view: "observations", dimensions: [{ field: "name" }], metrics: [{ measure: "count", aggregation: "count" }] } })).toMatch(/no dimensions/);
    expect(await bad({ query: { view: "observations", metrics: [{ measure: "latency", aggregation: "histogram" }] } })).toMatch(/histogram/);
    expect(await bad({ windowMinutes: 0 })).toMatch(/windowMinutes/);
    expect(await bad({ channel: "webhook", url: HOOK, secret: "short" })).toMatch(/16/);
    delete env.GATELANE_ENCRYPTION_KEY;
    expect((await call("POST", "/v1/alerts", errorRule())).status).toBe(503);
  });
});
