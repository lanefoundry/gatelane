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
    GATELANE_CAPTURE_TOKEN: CAPTURE, GATELANE_ADMIN_TOKEN: ADMIN,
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

  it("keeps the capture token working for the default project, and keeps project keys off routes that are not scoped yet", async () => {
    const a = await makeProject("alpha");
    await call("POST", "/api/public/ingestion", basic("pk-lf-anything", CAPTURE), batch("legacy"));
    expect((await call("GET", "/v1/traces", `Bearer ${CAPTURE}`)).json.traces.map((t: Json) => t.id)).toEqual(["legacy"]);
    expect((await call("GET", "/v1/traces", basic(a.pk, a.sk))).json.traces).toEqual([]);

    expect((await call("GET", "/v1/prompts", basic(a.pk, a.sk))).status).toBe(403);
    expect((await call("GET", "/v1/evaluators", basic(a.pk, a.sk))).status).toBe(403);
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
});
