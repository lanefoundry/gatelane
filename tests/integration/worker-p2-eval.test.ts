/**
 * Regressions for the P2 eval-side findings of the 2026-12-07 end-to-end run
 * (docs/reports/2026-12-07-e2e/summary.md, items 16, 17, 18, 20 and 22).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const CAPTURE = "capture-token";
const ADMIN = "admin-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: CAPTURE, GATELANE_ADMIN_TOKEN: ADMIN,
    GATELANE_ENCRYPTION_KEY: "e".repeat(64), GATELANE_WEBHOOK_BACKOFF_MS: "1",
  };
});
afterEach(() => vi.restoreAllMocks());

async function call(method: string, path: string, auth: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { ...(auth ? { Authorization: auth } : {}), "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  let json: Json = text;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON (e.g. a proxied upstream body) */ }
  return { status: res.status, json };
}

const admin = `Bearer ${ADMIN}`;
const capture = `Bearer ${CAPTURE}`;
const basic = (pk: string, sk: string) => `Basic ${btoa(`${pk}:${sk}`)}`;

async function project(name: string) {
  const p = await call("POST", "/v1/projects", admin, { name });
  const k = await call("POST", `/v1/projects/${p.json.id}/api-keys`, admin, {});
  return { id: p.json.id as string, key: basic(k.json.publicKey, k.json.secretKey) };
}

/** Capture outbound requests (webhooks) and answer 200. */
function stubFetch() {
  const sent: { url: string; body: Json }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response("ok", { status: 200 });
  });
  return sent;
}

describe("P2-16 webhook payloads carry the real project id", () => {
  it("prompt automation events and test sends use the prompt's project", async () => {
    const { id, key } = await project("alpha");
    const sent = stubFetch();
    expect((await call("POST", "/v1/prompt-automations", key, {
      name: "hook", events: ["created"], action: { type: "webhook", url: "https://hooks.example.com/p" },
    })).status).toBe(201);
    expect((await call("POST", "/v1/prompts", key, { name: "greet", prompt: "hi" })).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.prompt).toMatchObject({ name: "greet", projectId: id });

    const auto = (await call("GET", "/v1/prompt-automations", key)).json.automations[0];
    await call("POST", `/v1/prompt-automations/${auto.id}/test`, key);
    expect(sent.at(-1)!.body.prompt.projectId).toBe(id);
  });

  it("alert webhooks name the rule's project", async () => {
    const { id, key } = await project("alpha");
    const sent = stubFetch();
    const rule = await call("POST", "/v1/alerts", key, {
      name: "errors", channel: "webhook", url: "https://alerts.example.com/h", operator: ">=", threshold: 1, windowMinutes: 10,
      query: { view: "observations", metrics: [{ measure: "count", aggregation: "count" }] },
    });
    expect(rule.status).toBe(201);
    await call("POST", `/v1/alerts/${rule.json.id}/test`, key);
    expect(sent.at(-1)!.body).toMatchObject({ type: "alert.test", projectId: id });
  });
});

describe("P2-17 model price startDate is validated", () => {
  it("refuses garbage and stores a parsed date as UTC ISO", async () => {
    const { key } = await project("alpha");
    const bad = await call("POST", "/v1/model-prices", key, { modelPattern: "^m1$", inputPerMillion: 1, startDate: "not-a-date" });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/startDate/);
    expect((await call("POST", "/v1/model-prices", key, { modelPattern: "^m1$", inputPerMillion: 1, startDate: 20261201 })).status).toBe(400);

    expect((await call("POST", "/v1/model-prices", key, { modelPattern: "^m2$", inputPerMillion: 1, startDate: "2026-12-01T10:00:00+08:00" })).status).toBe(201);
    expect((await call("POST", "/v1/model-prices", key, { modelPattern: "^m3$", inputPerMillion: 1 })).status).toBe(201);
    const prices = (await call("GET", "/v1/model-prices", key)).json.prices as Json[];
    expect(prices.find((p) => p.modelPattern === "^m2$").startDate).toBe("2026-12-01T02:00:00.000Z");
    expect(prices.find((p) => p.modelPattern === "^m3$").startDate).toBeNull();
    expect(prices.some((p) => p.modelPattern === "^m1$")).toBe(false);
  });
});

describe("P2-18 the admin token works wherever the capture token does", () => {
  it("is accepted by /v1/capture and the canary write / split routes; project keys and anonymous calls are not", async () => {
    const { key } = await project("alpha");
    const routes: [string, string, unknown?][] = [
      ["POST", "/v1/capture", { prompt: [{ role: "user", content: "hi" }], model: "m", response: { content: "yo" } }],
      ["POST", "/v1/canaries/nope/observe", {}],
      ["POST", "/v1/canaries/nope/samples", { samples: [] }],
      ["GET", "/v1/canaries/nope/stats"],
      ["GET", "/v1/canaries/nope/route?key=x"],
    ];
    for (const [method, path, body] of routes) {
      expect((await call(method, path, admin, body)).status, `admin ${path}`).not.toBe(401);
      expect((await call(method, path, capture, body)).status, `capture ${path}`).not.toBe(401);
      expect((await call(method, path, key, body)).status, `project key ${path}`).toBe(401);
      expect((await call(method, path, null, body)).status, `anonymous ${path}`).toBe(401);
    }
    const created = await call("POST", "/v1/canaries", admin, {
      gate_run_id: "run-1", candidate_ref: "a@v2", baseline_ref: "a@v1", initial_traffic_percent: 10,
      observation_window: "1h", report: {}, decision: {},
    });
    expect(created.status).toBe(201);
    expect((await call("GET", `/v1/canaries/${created.json.id}/proxy/x`, null, undefined, { "x-gatelane-token": ADMIN })).status).not.toBe(401);
    expect((await call("GET", `/v1/canaries/${created.json.id}/proxy/x`, null, undefined, { "x-gatelane-token": "sk-gl-nope" })).status).toBe(401);
  });

  it("refuses everyone when the capture token is not configured, instead of matching an absent header", async () => {
    delete env.GATELANE_CAPTURE_TOKEN;
    expect((await call("POST", "/v1/canaries/nope/observe", null, {})).status).toBe(401);
    expect((await call("POST", "/v1/canaries/nope/observe", admin, {})).status).not.toBe(401);
  });
});

describe("P2-20 eval filters, since and dataset item ids", () => {
  it("status filters are case-insensitive", async () => {
    const { key } = await project("alpha");
    await call("POST", "/v1/eval-datasets", key, { name: "golden" });
    await call("POST", "/v1/eval-datasets/golden/items", key, { id: "i1", input: "q1" });
    await call("POST", "/v1/eval-datasets/golden/items", key, { id: "i2", input: "q2" });
    await call("PATCH", "/v1/eval-datasets/golden/items/i2", key, { status: "archived" });
    for (const s of ["archived", "ARCHIVED", "Archived"]) {
      expect((await call("GET", `/v1/eval-datasets/golden?status=${s}`, key)).json.items.map((i: Json) => i.id), s).toEqual(["i2"]);
    }
    expect((await call("GET", "/v1/eval-datasets/golden?status=active", key)).json.items.map((i: Json) => i.id)).toEqual(["i1"]);
  });

  it("evaluator run refuses an invalid since", async () => {
    env.GATELANE_JUDGE_PROVIDER = "mock";
    const { key } = await project("alpha");
    const ev = await call("POST", "/v1/evaluators", key, { name: "judge", prompt: "Rate {{output}}", scoreName: "q" });
    const bad = await call("POST", `/v1/evaluators/${ev.json.id}/run`, key, { since: "not-a-date" });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/since/);
    expect((await call("POST", `/v1/evaluators/${ev.json.id}/run`, key, { since: "2026-01-01T00:00:00Z" })).status).toBe(200);
  });

  it("re-posting an item id updates it; the same id in another project is independent", async () => {
    const a = await project("alpha");
    const b = await project("beta");
    for (const p of [a, b]) await call("POST", "/v1/eval-datasets", p.key, { name: "golden" });

    expect((await call("POST", "/v1/eval-datasets/golden/items", a.key, { id: "fixed", input: "v1" })).status).toBe(201);
    const again = await call("POST", "/v1/eval-datasets/golden/items", a.key, { id: "fixed", input: "v2", expectedOutput: "e2" });
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ id: "fixed" });
    const items = (await call("GET", "/v1/eval-datasets/golden", a.key)).json.items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "fixed", input: "v2", expectedOutput: "e2", status: "ACTIVE" });

    // Another project: no conflict, and nothing of project a shows through.
    expect((await call("POST", "/v1/eval-datasets/golden/items", b.key, { id: "fixed", input: "other" })).status).toBe(201);
    expect((await call("GET", "/v1/eval-datasets/golden", b.key)).json.items.map((i: Json) => i.input)).toEqual(["other"]);
    expect((await call("GET", "/v1/eval-datasets/golden", a.key)).json.items.map((i: Json) => i.input)).toEqual(["v2"]);
    // Archiving in b leaves a's item alone.
    await call("PATCH", "/v1/eval-datasets/golden/items/fixed", b.key, { status: "ARCHIVED" });
    expect((await call("GET", "/v1/eval-datasets/golden", a.key)).json.items[0].status).toBe("ACTIVE");

    // Within a project an id stays in one dataset.
    await call("POST", "/v1/eval-datasets", a.key, { name: "silver" });
    expect((await call("POST", "/v1/eval-datasets/silver/items", a.key, { id: "fixed", input: "x" })).status).toBe(409);
  });

  it("migration 0018 gives existing items their dataset's project", () => {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
    const at = files.findIndex((f) => f.startsWith("0018_"));
    for (const f of files.slice(0, at)) db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
    db.exec(`
      INSERT INTO projects (id, name) VALUES ('other', 'other');
      INSERT INTO eval_datasets (id, project_id, name) VALUES ('d1', 'default', 'golden'), ('d2', 'other', 'golden');
      INSERT INTO eval_dataset_items (id, dataset_id, input, status) VALUES ('i1', 'd1', '"q"', 'ARCHIVED'), ('i2', 'd2', '"r"', 'ACTIVE');
    `);
    for (const f of files.slice(at)) db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
    expect(db.prepare("SELECT id, project_id, dataset_id, status FROM eval_dataset_items ORDER BY id").all().map((r) => ({ ...r }))).toEqual([
      { id: "i1", project_id: "default", dataset_id: "d1", status: "ARCHIVED" },
      { id: "i2", project_id: "other", dataset_id: "d2", status: "ACTIVE" },
    ]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    db.exec("INSERT INTO eval_dataset_items (id, project_id, dataset_id, input) VALUES ('i1', 'other', 'd2', '1')");
    expect(() => db.exec("INSERT INTO eval_dataset_items (id, project_id, dataset_id, input) VALUES ('i1', 'other', 'd2', '1')")).toThrow(/UNIQUE/);
  });
});

describe("P2-22 delete routes for eval datasets, queue items and evaluators", () => {
  it("deletes a dataset with its items, project-scoped", async () => {
    const a = await project("alpha");
    const b = await project("beta");
    await call("POST", "/v1/eval-datasets", a.key, { name: "golden" });
    await call("POST", "/v1/eval-datasets/golden/items", a.key, { id: "i1", input: "q" });

    expect((await call("DELETE", "/v1/eval-datasets/golden", b.key)).status).toBe(404);
    expect((await call("GET", "/v1/eval-datasets/golden", a.key)).status).toBe(200);
    expect((await call("DELETE", "/v1/eval-datasets/golden", a.key)).status).toBe(204);
    expect((await call("GET", "/v1/eval-datasets/golden", a.key)).status).toBe(404);
    expect((await call("DELETE", "/v1/eval-datasets/golden", a.key)).status).toBe(404);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM eval_dataset_items").first<{ n: number }>())!.n).toBe(0);
    // The name and the item id are free again.
    await call("POST", "/v1/eval-datasets", a.key, { name: "golden" });
    expect((await call("POST", "/v1/eval-datasets/golden/items", a.key, { id: "i1", input: "q" })).status).toBe(201);
  });

  it("deletes an annotation queue item, project-scoped", async () => {
    const a = await project("alpha");
    const b = await project("beta");
    await call("POST", "/api/public/ingestion", a.key, { batch: [{ id: "e1", type: "trace-create", timestamp: "2026-12-07T10:00:00.000Z", body: { id: "t1", name: "ask" } }] });
    const cfg = await call("POST", "/v1/score-configs", a.key, { name: "quality", dataType: "NUMERIC" });
    const q = await call("POST", "/v1/annotation-queues", a.key, { name: "review", scoreConfigIds: [cfg.json.id] });
    expect((await call("POST", `/v1/annotation-queues/${q.json.id}/items`, a.key, { objectType: "TRACE", objectId: "t1" })).json.added).toBe(1);
    const item = (await call("GET", `/v1/annotation-queues/${q.json.id}/items`, a.key)).json.items[0];

    expect((await call("DELETE", `/v1/annotation-queues/${q.json.id}/items/${item.id}`, b.key)).status).toBe(404);
    expect((await call("DELETE", `/v1/annotation-queues/${q.json.id}/items/${item.id}`, a.key)).status).toBe(204);
    expect((await call("GET", `/v1/annotation-queues/${q.json.id}/items`, a.key)).json.items).toEqual([]);
    expect((await call("DELETE", `/v1/annotation-queues/${q.json.id}/items/${item.id}`, a.key)).status).toBe(404);
  });

  it("deletes an evaluator and its job log, project-scoped", async () => {
    const a = await project("alpha");
    const b = await project("beta");
    const ev = await call("POST", "/v1/evaluators", a.key, { name: "judge", prompt: "Rate {{output}}", scoreName: "q" });
    await env.DB.prepare("INSERT INTO evaluator_jobs (evaluator_id, trace_id, status) VALUES (?, 't1', 'COMPLETED')").bind(ev.json.id).run();

    expect((await call("DELETE", `/v1/evaluators/${ev.json.id}`, b.key)).status).toBe(404);
    expect((await call("DELETE", `/v1/evaluators/${ev.json.id}`, a.key)).status).toBe(204);
    expect((await call("GET", "/v1/evaluators", a.key)).json.evaluators).toEqual([]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM evaluator_jobs").first<{ n: number }>())!.n).toBe(0);
    expect((await call("DELETE", `/v1/evaluators/${ev.json.id}`, a.key)).status).toBe(404);
  });
});
