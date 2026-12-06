import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { scheduled } from "../../apps/worker/src/scheduled.js";
import { CanaryRouter, canaryBucket as sdkBucket } from "../../packages/gatelane-sdk/src/canary.js";
import {
  canaryBucket,
  decideCanary,
  normalQuantile,
  parseCanaryRule,
  type CanarySample,
} from "../../packages/gatelane-engine/src/canary.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };

beforeEach(() => {
  env = { DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {}, GATELANE_CAPTURE_TOKEN: TOKEN };
});
afterEach(() => vi.unstubAllGlobals());

async function raw(method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) {
  return worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { "content-type": "application/json", ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    env as never,
    {} as never,
  );
}
async function call(method: string, path: string, body?: unknown) {
  const res = await raw(method, path, { body, headers: { Authorization: `Bearer ${TOKEN}` } });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}

async function createCanary(extra: Record<string, unknown> = {}) {
  const { status, json } = await call("POST", "/v1/canaries", {
    gate_run_id: "run-1",
    candidate_ref: "agent@v2",
    baseline_ref: "agent@v1",
    candidate_url: "http://candidate.test/api",
    baseline_url: "http://baseline.test/api",
    initial_traffic_percent: 10,
    observation_window: "1h",
    report: {},
    decision: {},
    rule: { min_samples: 50 },
    ...extra,
  });
  expect(status).toBe(201);
  return json;
}

/** Move the canary's window so that `fraction` of it has elapsed. */
async function setElapsed(id: string, fraction: number) {
  const now = Date.now();
  const hour = 3_600_000;
  await env.DB.prepare("UPDATE canary_deployments SET started_at = ?, observation_ends_at = ? WHERE id = ?")
    .bind(new Date(now - fraction * hour).toISOString(), new Date(now + (1 - fraction) * hour).toISOString(), id)
    .run();
}

function samples(variant: "candidate" | "baseline", n: number, okRate: number, latency = 100): CanarySample[] {
  return Array.from({ length: n }, (_, i) => ({ variant, ok: i < Math.round(n * okRate), latencyMs: latency + (i % 7) }));
}

async function feed(id: string, list: CanarySample[]) {
  for (let i = 0; i < list.length; i += 1000) expect((await call("POST", `/v1/canaries/${id}/samples`, { samples: list.slice(i, i + 1000) })).status).toBe(200);
}

describe("canary traffic split", () => {
  it("routes keys stickily to about the traffic share, in the Worker and both SDKs", async () => {
    const c = await createCanary();
    expect(c).toMatchObject({ baselineRef: "agent@v1", rule: { metric: "success", min_samples: 50, alpha: 0.05, min_delta: 0 } });
    const first = await call("GET", `/v1/canaries/${c.id}/route?key=user-1`);
    expect(first.json).toMatchObject({ canaryId: c.id, trafficPercent: 10, state: "observing" });
    expect((await call("GET", `/v1/canaries/${c.id}/route?key=user-1`)).json.variant).toBe(first.json.variant);
    expect(first.json.ref).toBe(first.json.variant === "candidate" ? "agent@v2" : "agent@v1");

    let candidate = 0;
    for (let i = 0; i < 2000; i++) if ((await canaryBucket(c.id, `u${i}`)) < 1000) candidate++;
    expect(candidate / 2000).toBeGreaterThan(0.08);
    expect(candidate / 2000).toBeLessThan(0.12);

    // Shared test vectors with the Python SDK (packages/gatelane-sdk-py/tests/test_canary.py).
    for (const [key, bucket] of [["user-1", 8943], ["user-2", 9509], ["abc", 9764], ["session-42", 3258]] as const) {
      expect(await canaryBucket("canary-test", key)).toBe(bucket);
      expect(await sdkBucket("canary-test", key)).toBe(bucket);
    }
    expect((await raw("GET", `/v1/canaries/${c.id}/route?key=x`)).status).toBe(401);
    expect((await call("GET", `/v1/canaries/${c.id}/route`)).status).toBe(400);
  });

  it("proxies to the chosen side and records each request as a sample", async () => {
    const c = await createCanary({ initial_traffic_percent: 50 });
    const upstream = vi.fn(async (url: string, init: RequestInit) => {
      const h = new Headers(init.headers);
      return new Response(JSON.stringify({ url, auth: h.get("authorization"), token: h.get("x-gatelane-token") }), {
        status: url.startsWith("http://candidate.test") ? 500 : 200,
      });
    });
    vi.stubGlobal("fetch", upstream);

    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const res = await raw("POST", `/v1/canaries/${c.id}/proxy/chat?stream=0`, {
        body: { q: "hi" },
        headers: { "x-gatelane-token": TOKEN, "x-gatelane-route-key": `user-${i}`, Authorization: "Bearer agent-key" },
      });
      const variant = res.headers.get("x-gatelane-variant")!;
      seen.add(variant);
      const body = (await res.json()) as Json;
      expect(body.url).toBe(`http://${variant}.test/api/chat?stream=0`);
      expect(body).toMatchObject({ auth: "Bearer agent-key", token: null });
      expect(res.status).toBe(variant === "candidate" ? 500 : 200);
    }
    expect([...seen].sort()).toEqual(["baseline", "candidate"]);
    const stats = (await call("GET", `/v1/canaries/${c.id}/stats`)).json.decision;
    expect(stats.candidate.metric.mean).toBe(0);
    expect(stats.baseline.metric.mean).toBe(1);
    expect(stats.candidate.samples + stats.baseline.samples).toBe(40);
    expect((await raw("GET", `/v1/canaries/${c.id}/proxy/x`)).status).toBe(401);
  });

  it("validates samples and the rule", async () => {
    const c = await createCanary();
    expect((await call("POST", `/v1/canaries/${c.id}/samples`, { samples: [{ variant: "other", ok: true }] })).json.error).toMatch(/variant/);
    expect((await call("POST", `/v1/canaries/${c.id}/samples`, { variant: "candidate" })).json.error).toMatch(/needs ok, score or latencyMs/);
    expect((await call("POST", `/v1/canaries/${c.id}/samples`, { variant: "candidate", latency_ms: 12 })).json).toEqual({ accepted: 1 });
    expect((await call("POST", "/v1/canaries", { gate_run_id: "r", candidate_ref: "x", report: {}, decision: {}, rule: { alpha: 2 } })).status).toBe(400);
    expect(() => parseCanaryRule({ metric: "p95" })).toThrow(/metric/);
  });
});

describe("statistical promote / rollback", () => {
  it("rolls back early when the candidate is clearly worse", async () => {
    const c = await createCanary();
    await setElapsed(c.id, 0.25);
    await feed(c.id, [...samples("candidate", 300, 0.85), ...samples("baseline", 300, 0.99)]);
    await scheduled(env as never);
    const after = (await call("GET", `/v1/canaries/${c.id}`)).json;
    expect(after).toMatchObject({ state: "rolled_back", trafficPercent: 0 });
    expect(after.error).toMatch(/^Auto-rollback: candidate success significantly worse: Δ -0\.140/);
    expect(after.lastDecision.action).toBe("rollback");
    expect((await call("GET", `/v1/canaries/${c.id}/route?key=anyone`)).json.variant).toBe("baseline");
    expect((await call("POST", `/v1/canaries/${c.id}/samples`, { variant: "candidate", ok: true })).status).toBe(409);
    const audit = await env.DB.prepare("SELECT action FROM audit_log WHERE resource_id = ?").bind(c.id).all<{ action: string }>();
    expect(audit.results.map((r) => r.action)).toEqual(["auto_rollback"]);
  });

  it("does not stop early on a small difference, then promotes at the end only when Δ is positive", async () => {
    const better = await createCanary();
    await setElapsed(better.id, 0.1);
    await feed(better.id, [...samples("candidate", 400, 0.97), ...samples("baseline", 400, 0.9)]);
    await scheduled(env as never);
    expect((await call("GET", `/v1/canaries/${better.id}`)).json).toMatchObject({ state: "observing", lastDecision: { action: "continue" } });

    await setElapsed(better.id, 1.01);
    await scheduled(env as never);
    const promoted = (await call("GET", `/v1/canaries/${better.id}`)).json;
    expect(promoted).toMatchObject({ state: "promoted", trafficPercent: 100, lastDecision: { action: "promote" } });
    expect(promoted.lastDecision.interval[0]).toBeGreaterThan(0);

    const same = await createCanary();
    await feed(same.id, [...samples("candidate", 400, 0.95), ...samples("baseline", 400, 0.95)]);
    await setElapsed(same.id, 1.01);
    await scheduled(env as never);
    const held = (await call("GET", `/v1/canaries/${same.id}`)).json;
    expect(held).toMatchObject({ state: "observing", trafficPercent: 10, lastDecision: { action: "hold" } });
    expect(held.lastDecision.reason).toMatch(/no significant difference above 0/);
  });

  it("keeps the old behaviour for canaries without a rule", async () => {
    const legacy = await createCanary({ rule: undefined });
    expect(legacy.rule).toBeNull();
    await setElapsed(legacy.id, 1.01);
    await scheduled(env as never);
    expect((await call("GET", `/v1/canaries/${legacy.id}`)).json.state).toBe("promoted");
  });

  it("the SDK router routes and records against the Worker", async () => {
    const c = await createCanary({ initial_traffic_percent: 30 });
    const fetchImpl = ((url: string, init?: RequestInit) => worker.fetch(new Request(url, init), env as never, {} as never)) as typeof fetch;
    const router = new CanaryRouter({ endpoint: "http://local", token: TOKEN, canaryId: c.id, fetchImpl });
    const r = await router.route("user-7");
    expect(r).toMatchObject({ trafficPercent: 30, state: "observing" });
    expect(r.variant).toBe((await call("GET", `/v1/canaries/${c.id}/route?key=user-7`)).json.variant);
    expect(await router.record([{ variant: r.variant, ok: true, latencyMs: 80 }, { variant: "baseline", score: 0.7 }])).toBe(2);
  });
});

describe("canary statistics", () => {
  const rule = parseCanaryRule({ min_samples: 30, max_latency_increase_ms: 50 });

  it("uses a stricter boundary early (O'Brien-Fleming) and waits for enough samples", () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.96, 2);
    expect(decideCanary([], rule, 0.25).zCritical).toBeCloseTo(1.96 / 0.5, 2);
    expect(decideCanary([], rule, 0.5)).toMatchObject({ action: "continue", delta: null });
    expect(decideCanary([], rule, 1).action).toBe("hold");
  });

  it("rolls back on latency well above the allowed increase", () => {
    const list = [...samples("candidate", 100, 1, 400), ...samples("baseline", 100, 1, 100)];
    const d = decideCanary(list, rule, 0.5);
    expect(d.action).toBe("rollback");
    expect(d.reason).toMatch(/latency \+300 ms, significantly above the \+50 ms limit/);
  });

  it("decides on scores, and allows a non-inferiority margin", () => {
    const scores = (variant: "candidate" | "baseline", mean: number): CanarySample[] =>
      Array.from({ length: 200 }, (_, i) => ({ variant, score: mean + ((i % 5) - 2) * 0.02 }));
    const list = [...scores("candidate", 0.8), ...scores("baseline", 0.8)];
    expect(decideCanary(list, parseCanaryRule({ metric: "score", min_samples: 30 }), 1).action).toBe("hold");
    expect(decideCanary(list, parseCanaryRule({ metric: "score", min_samples: 30, min_delta: -0.02 }), 1).action).toBe("promote");
  });
});
