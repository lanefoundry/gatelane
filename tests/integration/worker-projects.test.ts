import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const CAPTURE = "capture-token";
const ADMIN = "admin-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown>;

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: CAPTURE, GATELANE_ADMIN_TOKEN: ADMIN, GATELANE_JUDGE_PROVIDER: "mock",
  };
});

async function call(method: string, path: string, auth: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { Authorization: auth, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}

const admin = `Bearer ${ADMIN}`;
const basic = (pk: string, sk: string) => `Basic ${btoa(`${pk}:${sk}`)}`;

async function makeProject(name: string) {
  const p = await call("POST", "/v1/projects", admin, { name });
  expect(p.status).toBe(201);
  const k = await call("POST", `/v1/projects/${p.json.id}/api-keys`, admin, { note: "test" });
  expect(k.status).toBe(201);
  return { id: p.json.id as string, pk: k.json.publicKey as string, sk: k.json.secretKey as string, keyId: k.json.id as string };
}

const batch = (traceId: string, extra: Record<string, unknown> = {}) => ({
  batch: [
    { id: `${traceId}-e1`, type: "trace-create", timestamp: "2026-12-07T10:00:00.000Z", body: { id: traceId, name: "ask", userId: "u1", sessionId: "s1", environment: "production", ...extra } },
    { id: `${traceId}-e2`, type: "generation-create", timestamp: "2026-12-07T10:00:00.100Z", body: { id: `${traceId}-g`, traceId, name: "llm", model: "m", startTime: "2026-12-07T10:00:00.100Z", endTime: "2026-12-07T10:00:00.900Z", usage: { input: 10, output: 5 } } },
    { id: `${traceId}-e3`, type: "score-create", timestamp: "2026-12-07T10:00:01.000Z", body: { id: `${traceId}-s`, traceId, name: "ok", value: 1 } },
  ],
});

describe("projects and API keys", () => {
  it("manages projects and keys with the admin token only; the secret is returned once and stored hashed", async () => {
    const a = await makeProject("Quid Pro Quo");
    expect(a.id).toBe("quid-pro-quo");
    expect(a.pk).toMatch(/^pk-gl-/);
    expect(a.sk).toMatch(/^sk-gl-/);
    const keys = await call("GET", `/v1/projects/${a.id}/api-keys`, admin);
    expect(keys.json.apiKeys[0]).toMatchObject({ publicKey: a.pk, secretHint: `…${a.sk.slice(-4)}` });
    expect(JSON.stringify(keys.json)).not.toContain(a.sk);
    const raw = (env.DB as { raw: { prepare: (s: string) => { all: () => Json[] } } }).raw.prepare("SELECT * FROM api_keys").all();
    expect(JSON.stringify(raw)).not.toContain(a.sk);

    expect((await call("GET", "/v1/projects", `Bearer ${CAPTURE}`)).status).toBe(403);
    expect((await call("GET", "/v1/projects", basic(a.pk, a.sk))).status).toBe(403);
    const list = await call("GET", "/v1/projects", admin);
    expect(list.json.projects.map((p: Json) => p.id)).toEqual(["default", "quid-pro-quo"]);
    expect((await call("POST", "/v1/projects", admin, { name: "Quid Pro Quo" })).status).toBe(409);
  });

  it("isolates traces, sessions, users, scores and metrics between projects", async () => {
    const a = await makeProject("alpha");
    const b = await makeProject("beta");
    expect((await call("POST", "/api/public/ingestion", basic(a.pk, a.sk), batch("ta"))).json.errors).toEqual([]);
    expect((await call("POST", "/api/public/ingestion", basic(b.pk, b.sk), batch("tb"))).json.errors).toEqual([]);

    const A = basic(a.pk, a.sk);
    expect((await call("GET", "/v1/traces", A)).json.traces.map((t: Json) => t.id)).toEqual(["ta"]);
    expect((await call("GET", "/v1/traces/tb", A)).status).toBe(404);
    expect((await call("GET", "/v1/sessions/s1", A)).json.traces.map((t: Json) => t.id)).toEqual(["ta"]);
    expect((await call("GET", "/v1/users/u1", A)).json.traceCount).toBe(1);
    expect((await call("GET", "/v1/scores", A)).json.scores.map((s: Json) => s.id)).toEqual(["ta-s"]);
    const m = await call("POST", "/v1/metrics/query", A, {
      view: "observations", metrics: [{ measure: "count", aggregation: "count" }],
      fromTimestamp: "2026-12-07T00:00:00Z", toTimestamp: "2026-12-08T00:00:00Z",
    });
    expect(m.json.data[0].count_count).toBe(1);
    const daily = await call("GET", "/v1/metrics/daily?since=2026-12-07T00:00:00Z", A);
    expect(daily.json.rows).toHaveLength(1);

    // Bearer with the secret alone works too; a wrong public key does not.
    expect((await call("GET", "/v1/traces", `Bearer ${a.sk}`)).json.traces).toHaveLength(1);
    expect((await call("GET", "/v1/traces", basic(b.pk, a.sk))).status).toBe(401);

    // The admin token sees each project through the header; nothing lands in default.
    expect((await call("GET", "/v1/traces", admin, undefined, { "X-Gatelane-Project": "beta" })).json.traces.map((t: Json) => t.id)).toEqual(["tb"]);
    expect((await call("GET", "/v1/traces", admin)).json.traces).toEqual([]);
    expect((await call("GET", "/v1/traces", admin, undefined, { "X-Gatelane-Project": "nope" })).status).toBe(404);
  });

  it("refuses writes to ids that belong to another project", async () => {
    const a = await makeProject("alpha");
    const b = await makeProject("beta");
    await call("POST", "/api/public/ingestion", basic(a.pk, a.sk), batch("shared"));
    const r = await call("POST", "/api/public/ingestion", basic(b.pk, b.sk), batch("shared", { name: "hijack" }));
    expect(r.json.errors.map((e: Json) => e.status)).toEqual([409, 409, 409]);
    expect(r.json.successes).toEqual([]);
    const t = await call("GET", "/v1/traces/shared", basic(a.pk, a.sk));
    expect(t.json.name).toBe("ask");
    expect(t.json.observations).toHaveLength(1);
    // A score on another project's trace is refused through the single-object endpoint too.
    expect((await call("POST", "/v1/scores", basic(b.pk, b.sk), { traceId: "shared", name: "x", value: 1 })).status).toBe(409);
    expect((await call("PATCH", "/api/public/generations", basic(b.pk, b.sk), { generationId: "shared-g", output: "x" })).status).toBe(404);
  });

  it("keeps the capture token working for the default project, and keeps project keys off instance-wide routes", async () => {
    const a = await makeProject("alpha");
    await call("POST", "/api/public/ingestion", basic("pk-lf-anything", CAPTURE), batch("legacy"));
    expect((await call("GET", "/v1/traces", `Bearer ${CAPTURE}`)).json.traces.map((t: Json) => t.id)).toEqual(["legacy"]);
    expect((await call("GET", "/v1/traces", basic(a.pk, a.sk))).json.traces).toEqual([]);

    expect((await call("GET", "/v1/oob?token=x", basic(a.pk, a.sk))).status).toBe(403);
    expect((await call("GET", "/v1/whoami", basic(a.pk, a.sk))).json).toEqual({ kind: "project", projectId: "alpha" });
  });

  it("scopes dashboards and alerts, and evaluates an alert on its own project", async () => {
    const a = await makeProject("alpha");
    const b = await makeProject("beta");
    const A = basic(a.pk, a.sk);
    const B = basic(b.pk, b.sk);
    const d = await call("POST", "/v1/dashboards", A, { name: "mine" });
    expect((await call("GET", "/v1/dashboards", B)).json.dashboards).toEqual([]);
    expect((await call("GET", `/v1/dashboards/${d.json.id}`, B)).status).toBe(404);
    await call("DELETE", `/v1/dashboards/${d.json.id}`, B);
    expect((await call("GET", `/v1/dashboards/${d.json.id}`, A)).status).toBe(200);

    await call("POST", "/api/public/ingestion", B, batch("tb"));
    const rule = await call("POST", "/v1/alerts", A, {
      name: "any obs", query: { view: "observations", metrics: [{ measure: "count", aggregation: "count" }] },
      windowMinutes: 10080, operator: ">", threshold: 0, channel: "webhook", url: "http://localhost:9/hook",
    });
    // Needs GATELANE_ENCRYPTION_KEY to store the url.
    if (rule.status === 503) {
      env.GATELANE_ENCRYPTION_KEY = "0".repeat(64);
      const again = await call("POST", "/v1/alerts", A, {
        name: "any obs", query: { view: "observations", metrics: [{ measure: "count", aggregation: "count" }] },
        windowMinutes: 10080, operator: ">", threshold: 0, channel: "webhook", url: "http://localhost:9/hook",
      });
      expect(again.status).toBe(201);
    } else {
      expect(rule.status).toBe(201);
    }
    expect((await call("GET", "/v1/alerts", B)).json.alerts).toEqual([]);
    const res = await call("POST", "/v1/alerts/evaluate", A);
    // Beta's observation is not alpha's: the count is 0, so the rule stays ok.
    expect(res.json.results).toHaveLength(1);
    expect(res.json.results[0]).toMatchObject({ value: 0, state: "ok" });
  });

  it("revokes keys and refuses to delete a project that still holds data", async () => {
    const a = await makeProject("alpha");
    await call("POST", "/api/public/ingestion", basic(a.pk, a.sk), batch("ta"));
    expect((await call("DELETE", `/v1/projects/${a.id}`, admin)).status).toBe(409);
    expect((await call("DELETE", `/v1/projects/${a.id}/api-keys/${a.keyId}`, admin)).status).toBe(204);
    expect((await call("GET", "/v1/traces", basic(a.pk, a.sk))).status).toBe(401);
    expect((await call("DELETE", "/v1/projects/default", admin)).status).toBe(400);
  });

  it("scopes prompts, protected labels and prompt automations per project", async () => {
    const a = await makeProject("alpha");
    const b = await makeProject("beta");
    const A = basic(a.pk, a.sk);
    const B = basic(b.pk, b.sk);
    // The same name lives in both projects with its own version numbers.
    expect((await call("POST", "/v1/prompts", A, { name: "greet", prompt: "hi from a", labels: ["production"] })).json.version).toBe(1);
    expect((await call("POST", "/v1/prompts", A, { name: "greet", prompt: "hi again", labels: ["production"] })).json.version).toBe(2);
    expect((await call("POST", "/v1/prompts", B, { name: "greet", prompt: "hi from b", labels: ["production"] })).json.version).toBe(1);
    expect((await call("GET", "/api/public/v2/prompts/greet", A)).json.prompt).toBe("hi again");
    expect((await call("GET", "/api/public/v2/prompts/greet", B)).json.prompt).toBe("hi from b");
    expect((await call("GET", "/v1/prompts", B)).json.data.map((p: Json) => p.versions)).toEqual([[1]]);
    expect((await call("GET", "/api/public/v3/prompts", A)).json.data.map((p: Json) => p.latestVersion)).toEqual([2]);
    expect((await call("GET", "/v1/prompts", admin)).json.data).toEqual([]);

    // A protected label in alpha does not protect beta's label.
    await call("POST", "/v1/prompt-protected-labels", admin, { label: "production" }, { "X-Gatelane-Project": "alpha" });
    expect((await call("POST", "/v1/prompts", A, { name: "greet", prompt: "x", labels: ["production"] })).status).toBe(403);
    expect((await call("POST", "/v1/prompts", B, { name: "greet", prompt: "y", labels: ["production"] })).status).toBe(200);

    // Deleting in beta leaves alpha alone.
    expect((await call("DELETE", "/api/public/v2/prompts/greet", B)).status).toBe(204);
    expect((await call("GET", "/v1/prompts/greet/versions", A)).json.versions).toHaveLength(2);

    env.GATELANE_ENCRYPTION_KEY = "0".repeat(64);
    const auto = await call("POST", "/v1/prompt-automations", A, { name: "hook", events: ["created"], action: { type: "webhook", url: "http://localhost:9/x" } });
    expect(auto.status).toBe(201);
    expect((await call("GET", "/v1/prompt-automations", B)).json.automations).toEqual([]);
    expect((await call("GET", `/v1/prompt-automations/${auto.json.id}/executions`, B)).status).toBe(404);
    await call("DELETE", `/v1/prompt-automations/${auto.json.id}`, B);
    expect((await call("GET", "/v1/prompt-automations", A)).json.automations).toHaveLength(1);
  });

  it("scopes datasets, score configs, annotation queues, evaluators, LLM connections and model prices", async () => {
    const a = await makeProject("alpha");
    const b = await makeProject("beta");
    const A = basic(a.pk, a.sk);
    const B = basic(b.pk, b.sk);
    // Far-future traces stay outside the evaluator window checked at the end.
    await call("POST", "/api/public/ingestion", A, batch("ta", { timestamp: "2099-01-01T00:00:00.000Z" }));
    await call("POST", "/api/public/ingestion", B, batch("tb", { timestamp: "2099-01-01T00:00:00.000Z" }));

    // Same dataset name in both projects; items cannot be copied from another project's trace.
    expect((await call("POST", "/v1/eval-datasets", A, { name: "golden" })).status).toBe(201);
    expect((await call("POST", "/v1/eval-datasets", B, { name: "golden" })).status).toBe(201);
    expect((await call("POST", "/v1/eval-datasets/golden/items", A, { sourceTraceId: "tb" })).status).toBe(404);
    expect((await call("POST", "/v1/eval-datasets/golden/items", A, { input: "q" })).status).toBe(201);
    expect((await call("GET", "/v1/eval-datasets/golden", B)).json.items).toEqual([]);

    const cfgA = await call("POST", "/v1/score-configs", A, { name: "quality", dataType: "NUMERIC", minValue: 0, maxValue: 1 });
    expect((await call("POST", "/v1/score-configs", B, { name: "quality", dataType: "NUMERIC" })).status).toBe(201);
    expect((await call("PATCH", `/v1/score-configs/${cfgA.json.id}`, B, { archived: true })).status).toBe(404);
    // Beta cannot build a queue on alpha's config, nor score against it.
    expect((await call("POST", "/v1/annotation-queues", B, { name: "q", scoreConfigIds: [cfgA.json.id] })).status).toBe(400);
    expect((await call("POST", "/v1/scores", B, { traceId: "tb", name: "quality", value: 0.5, configId: cfgA.json.id })).status).toBe(400);
    const qA = await call("POST", "/v1/annotation-queues", A, { name: "review", scoreConfigIds: [cfgA.json.id] });
    expect((await call("GET", `/v1/annotation-queues/${qA.json.id}`, B)).status).toBe(404);
    expect((await call("POST", `/v1/annotation-queues/${qA.json.id}/items`, A, { objectType: "TRACE", objectId: "tb" })).status).toBe(404);
    expect((await call("POST", `/v1/annotation-queues/${qA.json.id}/items`, A, { objectType: "SESSION", objectId: "nope" })).status).toBe(404);
    expect((await call("POST", `/v1/annotation-queues/${qA.json.id}/items`, A, { objectType: "TRACE", objectId: "ta" })).json.added).toBe(1);
    const item = (await call("POST", `/v1/annotation-queues/${qA.json.id}/next`, A, { user: "r" })).json.item;
    const done = await call("POST", `/v1/annotation-queues/${qA.json.id}/items/${item.id}/complete`, A, { scores: [{ configId: cfgA.json.id, value: 1 }] });
    expect(done.status).toBe(200);
    expect((await call("GET", "/v1/scores", A)).json.scores.map((s: Json) => s.name).sort()).toEqual(["ok", "quality"]);

    const ev = await call("POST", "/v1/evaluators", A, { name: "judge", prompt: "Rate {{output}}", scoreName: "judge" });
    expect((await call("POST", "/v1/evaluators", B, { name: "judge", prompt: "Rate {{output}}", scoreName: "judge" })).status).toBe(201);
    expect((await call("GET", "/v1/evaluators", B)).json.evaluators).toHaveLength(1);
    expect((await call("POST", `/v1/evaluators/${ev.json.id}/run`, B, {})).status).toBe(404);
    expect((await call("GET", `/v1/evaluators/${ev.json.id}/jobs`, B)).status).toBe(404);
    // Running alpha's evaluator only looks at alpha's traces (past ones: the window ends at now - delay).
    await call("POST", "/api/public/ingestion", A, batch("pa", { timestamp: "2026-12-02T00:00:00.000Z" }));
    await call("POST", "/api/public/ingestion", B, batch("pb", { timestamp: "2026-12-02T00:00:00.000Z" }));
    const run = await call("POST", `/v1/evaluators/${ev.json.id}/run`, A, { since: "2026-12-01T00:00:00Z" });
    expect(run.status).toBe(200);
    const jobs = (await call("GET", `/v1/evaluators/${ev.json.id}/jobs`, A)).json.jobs;
    expect(jobs.map((j: Json) => j.traceId)).toEqual(["pa"]);

    env.GATELANE_ENCRYPTION_KEY = "0".repeat(64);
    const conn = { provider: "my-openai", adapter: "openai", secretKey: "sk-test-123456" };
    expect((await call("PUT", "/v1/llm-connections", A, conn)).status).toBe(200);
    expect((await call("PUT", "/v1/llm-connections", B, { ...conn, secretKey: "sk-other-999999" })).status).toBe(200);
    const listA = (await call("GET", "/v1/llm-connections", A)).json;
    expect(JSON.stringify(listA)).toContain("3456");
    expect(JSON.stringify(listA)).not.toContain("9999");

    // Prices: a project price wins over a shared one; only the admin token adds shared prices.
    expect((await call("POST", "/v1/model-prices", A, { modelPattern: "^m$", inputPerMillion: 1, outputPerMillion: 1, shared: true })).status).toBe(403);
    expect((await call("POST", "/v1/model-prices", admin, { modelPattern: "^m$", inputPerMillion: 1000000, outputPerMillion: 0, shared: true })).status).toBe(201);
    expect((await call("POST", "/v1/model-prices", A, { modelPattern: "^m$", inputPerMillion: 2000000, outputPerMillion: 0 })).status).toBe(201);
    expect((await call("GET", "/v1/model-prices", B)).json.prices.map((p: Json) => p.shared)).toEqual([true]);
    await call("POST", "/api/public/ingestion", A, batch("ta2"));
    await call("POST", "/api/public/ingestion", B, batch("tb2"));
    expect((await call("GET", "/v1/traces/ta2", A)).json.observations[0].costUsd).toBe(20);
    expect((await call("GET", "/v1/traces/tb2", B)).json.observations[0].costUsd).toBe(10);
  });
});
