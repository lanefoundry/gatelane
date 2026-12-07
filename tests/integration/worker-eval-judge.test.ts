/**
 * Judge selection for online evaluators: the evaluator's own LLM connection,
 * then the instance judge (GATELANE_JUDGE_PROVIDER, including Workers AI),
 * then "no judge configured".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { runOnlineEvaluators } from "../../apps/worker/src/online-eval.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const ADMIN = "admin-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: "capture-token", GATELANE_ADMIN_TOKEN: ADMIN,
    GATELANE_ENCRYPTION_KEY: "e".repeat(64),
  };
});
afterEach(() => vi.restoreAllMocks());

async function call(method: string, path: string, auth: string | null, body?: unknown) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { ...(auth ? { Authorization: auth } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  let json: Json = text;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, json };
}

const admin = `Bearer ${ADMIN}`;
const basic = (pk: string, sk: string) => `Basic ${btoa(`${pk}:${sk}`)}`;

async function projectKey(name: string) {
  const p = await call("POST", "/v1/projects", admin, { name });
  const k = await call("POST", `/v1/projects/${p.json.id}/api-keys`, admin, {});
  return basic(k.json.publicKey, k.json.secretKey);
}

/** A project with one trace to judge. */
async function projectWithTrace(name: string) {
  const key = await projectKey(name);
  const ing = await call("POST", "/api/public/ingestion", key, {
    batch: [{ id: "e1", type: "trace-create", timestamp: "2026-06-01T00:00:00.000Z",
      body: { id: `t-${name}`, name: "ask", timestamp: "2026-06-01T00:00:00.000Z", input: "2+2?", output: "4" } }],
  });
  expect(ing.status).toBe(207);
  return key;
}

const evaluator = (extra: Record<string, unknown> = {}) => ({ name: "judge", prompt: "Rate {{output}}", scoreName: "q", delaySeconds: 0, ...extra });
const SINCE = { since: "2026-01-01T00:00:00Z" };

/** Stub the OpenAI-compatible endpoint of an LLM connection. */
function openaiStub(content = '{"score": 0.8, "reasoning": "correct"}') {
  const sent: { url: string; headers: Record<string, string>; body: Json }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    sent.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({
      model: "gpt-4o-mini", choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  return sent;
}

/** A fake Workers AI binding. */
function fakeAI(reply: unknown = { response: '{"score": 0.6, "reasoning": "ok"}', usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 } }) {
  const runs: { model: string; inputs: Json }[] = [];
  return { runs, binding: { run: async (model: string, inputs: Json) => { runs.push({ model, inputs }); return reply; } } };
}

const scoresOf = async (key: string) => (await call("GET", "/v1/scores", key)).json.scores as Json[];

describe("Workers AI instance judge", () => {
  it("scores through env.AI with the default model and records token usage", async () => {
    const key = await projectWithTrace("alpha");
    const ai = fakeAI();
    Object.assign(env, { GATELANE_JUDGE_PROVIDER: "workers-ai", AI: ai.binding });
    const ev = await call("POST", "/v1/evaluators", key, evaluator());
    const run = await call("POST", `/v1/evaluators/${ev.json.id}/run`, key, SINCE);
    expect(run.status).toBe(200);
    expect(run.json).toMatchObject({ scored: 1, failed: 0 });
    expect(ai.runs).toHaveLength(1);
    expect(ai.runs[0]!.model).toBe("@cf/meta/llama-4-scout-17b-16e-instruct");
    expect(ai.runs[0]!.inputs.messages.at(-1).content).toBe("Rate 4");
    const [score] = await scoresOf(key);
    expect(score).toMatchObject({ name: "q", value: 0.6, source: "EVAL" });
    expect(score.metadata).toMatchObject({
      judgeModel: "@cf/meta/llama-4-scout-17b-16e-instruct", judgeSource: "instance:workers-ai", judgeUsage: { input: 42, output: 7 },
    });
  });

  it("uses GATELANE_JUDGE_MODEL, and the evaluator's judgeModel over it", async () => {
    const key = await projectWithTrace("alpha");
    const ai = fakeAI({ choices: [{ message: { content: '{"score": 1, "reasoning": "x"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    Object.assign(env, { GATELANE_JUDGE_PROVIDER: "workers-ai", GATELANE_JUDGE_MODEL: "@cf/qwen/qwen3-30b-a3b-fp8", AI: ai.binding });
    const a = await call("POST", "/v1/evaluators", key, evaluator());
    const b = await call("POST", "/v1/evaluators", key, evaluator({ name: "judge2", judgeModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }));
    expect((await call("POST", `/v1/evaluators/${a.json.id}/run`, key, SINCE)).json.scored).toBe(1);
    expect((await call("POST", `/v1/evaluators/${b.json.id}/run`, key, SINCE)).json.scored).toBe(1);
    expect(ai.runs.map((r) => r.model)).toEqual(["@cf/qwen/qwen3-30b-a3b-fp8", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"]);
  });

  it("says the AI binding is missing instead of failing every job", async () => {
    const key = await projectWithTrace("alpha");
    env.GATELANE_JUDGE_PROVIDER = "workers-ai";
    const ev = await call("POST", "/v1/evaluators", key, evaluator());
    const run = await call("POST", `/v1/evaluators/${ev.json.id}/run`, key, SINCE);
    expect(run.status).toBe(400);
    expect(run.json.error).toMatch(/AI binding is missing/);
  });
});

describe("evaluator LLM connection as judge", () => {
  it("calls the evaluator's project connection with its key and model, and prices the call", async () => {
    const key = await projectWithTrace("alpha");
    env.GATELANE_JUDGE_PROVIDER = "mock"; // the connection wins over the instance judge
    const conn = await call("PUT", "/v1/llm-connections", key, {
      provider: "judge-openai", adapter: "openai", secretKey: "sk-judge-0001", baseURL: "https://llm.example.com/v1", customModels: ["gpt-4o-mini"], withDefaultModels: false,
    });
    expect(conn.status).toBe(200);
    const ev = await call("POST", "/v1/evaluators", key, evaluator({ judgeProvider: "judge-openai" }));
    expect(ev.status).toBe(201);
    const listed = (await call("GET", "/v1/evaluators", key)).json.evaluators[0];
    expect(listed).toMatchObject({ judgeProvider: "judge-openai", judgeModel: null });

    const sent = openaiStub();
    const run = await call("POST", `/v1/evaluators/${ev.json.id}/run`, key, SINCE);
    expect(run.json).toMatchObject({ scored: 1, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://llm.example.com/v1/chat/completions");
    expect(sent[0]!.headers.authorization).toBe("Bearer sk-judge-0001");
    expect(sent[0]!.body.model).toBe("gpt-4o-mini");
    const [score] = await scoresOf(key);
    expect(score).toMatchObject({ value: 0.8, comment: "correct" });
    expect(score.metadata).toMatchObject({ judgeModel: "gpt-4o-mini", judgeSource: "connection:judge-openai", judgeUsage: { input: 100, output: 20 } });
    expect(score.metadata.judgeCostUsd).toBeGreaterThan(0);
  });

  it("accepts the connection id, stores its provider name, and validates on update", async () => {
    const key = await projectWithTrace("alpha");
    const conn = await call("PUT", "/v1/llm-connections", key, { provider: "judge-openai", adapter: "openai", secretKey: "sk-1", customModels: [], withDefaultModels: false });
    const noModel = await call("POST", "/v1/evaluators", key, evaluator({ judgeProvider: "judge-openai" }));
    expect(noModel.status).toBe(400);
    expect(noModel.json.error).toMatch(/judgeModel is required/);
    const ev = await call("POST", "/v1/evaluators", key, evaluator({ judgeProvider: conn.json.id, judgeModel: "gpt-4o-mini" }));
    expect(ev.status).toBe(201);
    expect((await call("GET", "/v1/evaluators", key)).json.evaluators[0].judgeProvider).toBe("judge-openai");
    expect((await call("PATCH", `/v1/evaluators/${ev.json.id}`, key, { judgeModel: null })).status).toBe(400);
    expect((await call("PATCH", `/v1/evaluators/${ev.json.id}`, key, { judgeProvider: "nope" })).status).toBe(400);
    expect((await call("PATCH", `/v1/evaluators/${ev.json.id}`, key, { judgeProvider: 5 })).status).toBe(400);
    expect((await call("PATCH", `/v1/evaluators/${ev.json.id}`, key, { judgeProvider: null })).status).toBe(200);
    expect((await call("GET", "/v1/evaluators", key)).json.evaluators[0].judgeProvider).toBeNull();
  });

  it("never uses another project's connection", async () => {
    const a = await projectWithTrace("alpha");
    const b = await projectWithTrace("beta");
    const conn = await call("PUT", "/v1/llm-connections", a, { provider: "judge-openai", adapter: "openai", secretKey: "sk-alpha", customModels: ["gpt-4o-mini"] });
    // Neither by provider name nor by id.
    for (const ref of ["judge-openai", conn.json.id]) {
      const res = await call("POST", "/v1/evaluators", b, evaluator({ judgeProvider: ref }));
      expect(res.status).toBe(400);
      expect(res.json.error).toMatch(/not found in this project/);
    }
    // A row pointed at it anyway (e.g. written before validation) still resolves only in its own project.
    env.GATELANE_JUDGE_PROVIDER = "mock";
    const ev = await call("POST", "/v1/evaluators", b, evaluator());
    await env.DB.prepare("UPDATE evaluators SET judge_provider = 'judge-openai' WHERE id = ?").bind(ev.json.id).run();
    const sent = openaiStub();
    const run = await call("POST", `/v1/evaluators/${ev.json.id}/run`, b, SINCE);
    expect(run.status).toBe(400);
    expect(run.json.error).toMatch(/judge LLM connection "judge-openai" not found/);
    expect(sent).toHaveLength(0);
  });
});

describe("judge resolution order", () => {
  it("connection → instance judge → no judge configured (400)", async () => {
    const key = await projectWithTrace("alpha");
    await call("PUT", "/v1/llm-connections", key, { provider: "judge-openai", adapter: "openai", secretKey: "sk-1", customModels: ["gpt-4o-mini"], withDefaultModels: false });
    const withConn = await call("POST", "/v1/evaluators", key, evaluator({ name: "c", judgeProvider: "judge-openai" }));
    const plain = await call("POST", "/v1/evaluators", key, evaluator({ name: "p" }));

    // No instance judge: the connection evaluator still runs, the plain one is a clear 400.
    const sent = openaiStub();
    expect((await call("POST", `/v1/evaluators/${withConn.json.id}/run`, key, SINCE)).json.scored).toBe(1);
    const none = await call("POST", `/v1/evaluators/${plain.json.id}/run`, key, SINCE);
    expect(none.status).toBe(400);
    expect(none.json.error).toMatch(/no judge configured/);

    // With an instance judge, the plain evaluator falls back to it; the connection one keeps its connection.
    const ai = fakeAI();
    Object.assign(env, { GATELANE_JUDGE_PROVIDER: "workers-ai", AI: ai.binding });
    expect((await call("POST", `/v1/evaluators/${plain.json.id}/run`, key, SINCE)).json.scored).toBe(1);
    expect(ai.runs).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("cron runs evaluators with a connection and skips the rest with a log when there is no instance judge", async () => {
    const key = await projectWithTrace("alpha");
    await call("PUT", "/v1/llm-connections", key, { provider: "judge-openai", adapter: "openai", secretKey: "sk-1", customModels: ["gpt-4o-mini"], withDefaultModels: false });
    const withConn = await call("POST", "/v1/evaluators", key, evaluator({ name: "c", judgeProvider: "judge-openai" }));
    const plain = await call("POST", "/v1/evaluators", key, evaluator({ name: "p" }));
    // Judge everything since the start of the year (cron uses the creation time otherwise).
    await env.DB.prepare("UPDATE evaluators SET created_at = '2026-01-01T00:00:00.000Z'").run();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sent = openaiStub();
    const out = await runOnlineEvaluators(env as never);
    expect(out).toEqual([expect.objectContaining({ evaluatorId: withConn.json.id, scored: 1 })]);
    expect(sent).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(plain.json.id), expect.stringMatching(/no judge configured/));
  });
});
