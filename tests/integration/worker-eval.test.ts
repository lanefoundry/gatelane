import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import type { LLMCaller, LLMRequest, LLMResponse } from "@lanefoundry/gatelane-engine/llm";
import worker from "../../apps/worker/src/worker.js";
import { parseJudgeReply, renderPrompt, rowToEvaluator, runEvaluator, sampleFraction } from "../../apps/worker/src/online-eval.js";
import { canonicalJson } from "../../apps/worker/src/eval-api.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS),
    CAPTURES: { put: async () => undefined },
    GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: TOKEN,
    GATELANE_JUDGE_PROVIDER: "mock",
    GATELANE_JUDGE_API_KEY: "",
    GATELANE_JUDGE_MODEL: "judge-model",
  };
});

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

async function seedTraces() {
  await call("POST", "/v1/ingestion", {
    batch: [
      { type: "trace-create", body: { id: "t1", name: "support", tags: ["prod"], input: "where is my order?", output: "shipped", timestamp: "2026-12-01T00:00:00Z" } },
      { type: "trace-create", body: { id: "t2", name: "support", tags: ["dev"], input: "refund?", output: "sure", timestamp: "2026-12-01T00:01:00Z" } },
      { type: "trace-create", body: { id: "t3", name: "other", tags: ["prod"], input: "hi", output: "hello", timestamp: "2026-12-01T00:02:00Z" } },
      { type: "generation-create", body: { id: "g1", traceId: "t1", model: "gpt-4o", startTime: "2026-12-01T00:00:00Z", input: [{ role: "user", content: "where is my order?" }], output: "shipped", usage: { input: 1000, output: 500 } } },
    ],
  });
}

class FakeJudge implements LLMCaller {
  readonly provider = "fake";
  requests: LLMRequest[] = [];
  constructor(private reply: (req: LLMRequest) => string) {}
  async call(req: LLMRequest): Promise<LLMResponse> {
    this.requests.push(req);
    return {
      content: this.reply(req), cost_usd: 0.0001, latency_ms: 1, finish_reason: "stop",
      toCapturedCall: () => { throw new Error("unused"); },
    };
  }
}

describe("cost inference", () => {
  it("uses the built-in table, and custom prices override it", async () => {
    await seedTraces();
    let t = (await call("GET", "/v1/traces/t1")).json;
    // gpt-4o built-in: $2.50 / $10 per 1M tokens
    expect(t.observations[0].costUsd).toBeCloseTo((1000 * 2.5 + 500 * 10) / 1e6, 10);

    expect((await call("POST", "/v1/model-prices", { modelPattern: "^gpt-4o$", inputPerMillion: 1, outputPerMillion: 2 })).status).toBe(201);
    await call("POST", "/v1/ingestion", { batch: [{ type: "generation-create", body: { id: "g2", traceId: "t1", model: "gpt-4o", usage: { input: 1000, output: 1000 } } }] });
    t = (await call("GET", "/v1/traces/t1")).json;
    expect(t.observations.find((o: Json) => o.id === "g2").costUsd).toBeCloseTo(0.003, 10);

    // An explicit cost always wins; unknown models stay null.
    await call("POST", "/v1/ingestion", { batch: [
      { type: "generation-create", body: { id: "g3", traceId: "t1", model: "gpt-4o", usage: { input: 1 }, costDetails: { total: 9 } } },
      { type: "generation-create", body: { id: "g4", traceId: "t1", model: "my-local-model", usage: { input: 1 } } },
    ] });
    t = (await call("GET", "/v1/traces/t1")).json;
    expect(t.observations.find((o: Json) => o.id === "g3").costUsd).toBe(9);
    expect(t.observations.find((o: Json) => o.id === "g4").costUsd).toBeNull();

    expect((await call("POST", "/v1/model-prices", { modelPattern: "([", inputPerMillion: 1 })).status).toBe(400);
  });

  it("prices cache reads, cache writes and reasoning per bucket, for current and dated model names", async () => {
    await seedTraces();
    await call("POST", "/v1/ingestion", { batch: [
      // OpenAI shape: 10k prompt tokens of which 8k cached, 2k completion of which 500 reasoning.
      { type: "generation-create", body: { id: "c1", traceId: "t1", model: "gpt-5-mini-2025-08-07",
        usage: { prompt_tokens: 10000, completion_tokens: 2000, prompt_tokens_details: { cached_tokens: 8000 }, completion_tokens_details: { reasoning_tokens: 500 } } } },
      // Anthropic shape: cache read and cache creation reported next to input.
      { type: "generation-create", body: { id: "c2", traceId: "t1", model: "claude-sonnet-5-5",
        usage: { input_tokens: 1000, cache_read_input_tokens: 50000, cache_creation_input_tokens: 4000, output_tokens: 800 } } },
    ] });
    const obs = Object.fromEntries((await call("GET", "/v1/traces/t1")).json.observations.map((o: Json) => [o.id, o]));
    // gpt-5-mini: input $0.25, cached $0.025, output $2 per 1M
    expect(obs.c1.costUsd).toBeCloseTo((2000 * 0.25 + 8000 * 0.025 + 2000 * 2) / 1e6, 12);
    expect(obs.c1.costDetails.input).toBeCloseTo(2000 * 0.25e-6, 12);
    expect(obs.c1.costDetails.input_cached_tokens).toBeCloseTo(8000 * 0.025e-6, 12);
    expect(obs.c1.costDetails.output_reasoning_tokens).toBeCloseTo(500 * 2e-6, 12);
    // claude-sonnet-5-5: input $2, cache hit $0.10, 5m cache write $2.50, output $10 per 1M
    expect(obs.c2.costUsd).toBeCloseTo((1000 * 2 + 50000 * 0.1 + 4000 * 2.5 + 800 * 10) / 1e6, 12);

    // A custom price without cache prices charges cached tokens as input.
    await call("POST", "/v1/model-prices", { modelPattern: "^claude-sonnet-5-5$", inputPerMillion: 1, outputPerMillion: 1 });
    await call("POST", "/v1/model-prices", { modelPattern: "^gpt-5-mini", inputPerMillion: 1, outputPerMillion: 1, cacheReadPerMillion: 0.5 });
    await call("POST", "/v1/ingestion", { batch: [
      { type: "generation-create", body: { id: "c3", traceId: "t1", model: "claude-sonnet-5-5", usage: { input_tokens: 1000, cache_read_input_tokens: 1000, output_tokens: 1000 } } },
      { type: "generation-create", body: { id: "c4", traceId: "t1", model: "gpt-5-mini", usage: { prompt_tokens: 2000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 1000 } } } },
    ] });
    const after = Object.fromEntries((await call("GET", "/v1/traces/t1")).json.observations.map((o: Json) => [o.id, o]));
    expect(after.c3.costUsd).toBeCloseTo(3000 / 1e6, 12);
    expect(after.c4.costUsd).toBeCloseTo((1000 * 1 + 1000 * 0.5) / 1e6, 12);
    const prices = (await call("GET", "/v1/model-prices")).json.prices;
    expect(prices.find((p: Json) => p.modelPattern === "^gpt-5-mini")).toMatchObject({ cacheReadPerMillion: 0.5, cacheWritePerMillion: null });
    expect((await call("POST", "/v1/model-prices", { modelPattern: "x", cacheReadPerMillion: -1 })).status).toBe(400);
  });
});

describe("eval datasets", () => {
  it("adds items from traces and observations, archives, and freezes deterministically", async () => {
    await seedTraces();
    expect((await call("POST", "/v1/eval-datasets", { name: "support-golden" })).status).toBe(201);
    expect((await call("POST", "/v1/eval-datasets", { name: "support-golden" })).status).toBe(409);

    expect((await call("POST", "/v1/eval-datasets/support-golden/freeze")).status).toBe(400);

    await call("POST", "/v1/eval-datasets/support-golden/items", { id: "i1", sourceTraceId: "t1" });
    await call("POST", "/v1/eval-datasets/support-golden/items", { id: "i2", sourceObservationId: "g1" });
    await call("POST", "/v1/eval-datasets/support-golden/items", { id: "i3", input: "manual", expectedOutput: "ok" });
    expect((await call("POST", "/v1/eval-datasets/support-golden/items", { sourceTraceId: "missing" })).status).toBe(404);
    expect((await call("POST", "/v1/eval-datasets/nope/items", { input: "x" })).status).toBe(404);

    const ds = (await call("GET", "/v1/eval-datasets/support-golden")).json;
    const byId = Object.fromEntries(ds.items.map((i: Json) => [i.id, i]));
    expect(byId.i1).toMatchObject({ input: "where is my order?", expectedOutput: "shipped", sourceTraceId: "t1" });
    expect(byId.i2).toMatchObject({ input: [{ role: "user", content: "where is my order?" }], sourceTraceId: "t1", sourceObservationId: "g1" });

    expect((await call("PATCH", "/v1/eval-datasets/support-golden/items/i3", { status: "archived" })).json.status).toBe("ARCHIVED");
    expect((await call("GET", "/v1/eval-datasets")).json.datasets[0].itemCount).toBe(2);

    const f1 = await call("POST", "/v1/eval-datasets/support-golden/freeze");
    expect(f1.status).toBe(201);
    expect(f1.json).toMatchObject({ itemCount: 2, reused: false });
    expect(f1.json.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const f2 = await call("POST", "/v1/eval-datasets/support-golden/freeze");
    expect(f2.json).toMatchObject({ id: f1.json.id, contentHash: f1.json.contentHash, reused: true });

    const frozen = (await call("GET", `/v1/datasets/${f1.json.id}`)).json;
    expect(frozen.source_ref ?? frozen.sourceRef).toBe("eval-dataset:support-golden");
  });

  it("canonical JSON ignores key order", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }));
  });
});

describe("score configs and annotation queues", () => {
  it("enqueues, claims, validates against configs and completes", async () => {
    await seedTraces();
    const quality = (await call("POST", "/v1/score-configs", { name: "quality", dataType: "NUMERIC", minValue: 0, maxValue: 1 })).json.id;
    const tone = (await call("POST", "/v1/score-configs", { name: "tone", dataType: "CATEGORICAL", categories: ["polite", "rude"] })).json.id;
    expect((await call("POST", "/v1/score-configs", { name: "bad", dataType: "CATEGORICAL" })).status).toBe(400);

    const q = (await call("POST", "/v1/annotation-queues", { name: "review", scoreConfigIds: [quality, tone] })).json.id;
    expect((await call("POST", "/v1/annotation-queues", { name: "x", scoreConfigIds: ["missing"] })).status).toBe(400);

    const add = await call("POST", `/v1/annotation-queues/${q}/items`, {
      items: [{ objectType: "TRACE", objectId: "t1" }, { objectType: "OBSERVATION", objectId: "g1" }, { objectType: "TRACE", objectId: "t1" }],
    });
    expect(add.json.added).toBe(2);

    const next = (await call("POST", `/v1/annotation-queues/${q}/next`, { user: "alice" })).json.item;
    expect(next).toMatchObject({ objectType: "TRACE", objectId: "t1", assignedTo: "alice" });
    // Bob gets the other item, not Alice's.
    expect((await call("POST", `/v1/annotation-queues/${q}/next`, { user: "bob" })).json.item.objectId).toBe("g1");

    // Out of range: rejected, nothing written, item stays pending.
    const bad = await call("POST", `/v1/annotation-queues/${q}/items/${next.id}/complete`, {
      scores: [{ configId: tone, value: "polite" }, { configId: quality, value: 1.5 }],
    });
    expect(bad.status).toBe(400);
    expect((await call("GET", "/v1/scores?traceId=t1")).json.scores).toHaveLength(0);

    const ok = await call("POST", `/v1/annotation-queues/${q}/items/${next.id}/complete`, {
      scores: [{ configId: quality, value: 0.7, comment: "fine" }, { configId: tone, value: "polite" }],
    });
    expect(ok.json.scoreIds).toHaveLength(2);
    const scores = (await call("GET", "/v1/scores?traceId=t1")).json.scores;
    expect(scores.map((s: Json) => [s.name, s.value, s.source, s.author, s.queueId])).toEqual(
      expect.arrayContaining([["quality", 0.7, "ANNOTATION", "alice", q], ["tone", "polite", "ANNOTATION", "alice", q]]),
    );
    expect((await call("POST", `/v1/annotation-queues/${q}/items/${next.id}/complete`, { scores: [] })).status).toBe(400);

    const queues = (await call("GET", "/v1/annotation-queues")).json.queues;
    expect(queues[0]).toMatchObject({ pending: 1, completed: 1 });

    // Archived configs refuse new scores.
    await call("PATCH", `/v1/score-configs/${tone}`, { archived: true });
    expect((await call("POST", "/v1/scores", { traceId: "t1", name: "tone", value: "rude", configId: tone })).status).toBe(400);
  });
});

describe("TEXT and CORRECTION scores", () => {
  it("validates TEXT length, allows TEXT configs, and keeps one correction per target", async () => {
    await seedTraces();
    const text = await call("POST", "/v1/scores", { traceId: "t1", name: "note", value: "tone is too formal", dataType: "TEXT" });
    expect(text.status).toBe(201);
    expect((await call("POST", "/v1/scores", { traceId: "t1", name: "note", value: "", dataType: "TEXT" })).status).toBe(400);
    expect((await call("POST", "/v1/scores", { traceId: "t1", name: "note", value: "x".repeat(501), dataType: "TEXT" })).status).toBe(400);
    expect((await call("POST", "/v1/scores", { traceId: "t1", name: "note", value: 1, dataType: "BOGUS" })).status).toBe(400);

    expect((await call("POST", "/v1/score-configs", { name: "notes", dataType: "TEXT" })).status).toBe(201);
    expect((await call("POST", "/v1/score-configs", { name: "fix", dataType: "CORRECTION" })).status).toBe(400);

    // Corrections: one per trace / observation; a later one replaces the earlier.
    expect((await call("POST", "/v1/scores", { sessionId: "s", name: "output", value: "x", dataType: "CORRECTION" })).status).toBe(400);
    await call("POST", "/v1/scores", { traceId: "t1", observationId: "g1", name: "output", value: "Your order shipped on Monday.", dataType: "CORRECTION" });
    await call("POST", "/v1/scores", { traceId: "t1", observationId: "g1", name: "output", value: { answer: "shipped Monday" }, dataType: "CORRECTION" });
    await call("POST", "/v1/scores", { traceId: "t1", name: "output", value: "trace-level fix", dataType: "CORRECTION" });
    const scores = (await call("GET", "/v1/traces/t1")).json.scores as Json[];
    const corrections = scores.filter((x) => x.dataType === "CORRECTION");
    expect(corrections).toHaveLength(2);
    expect(corrections.find((x) => x.observationId === "g1")).toMatchObject({ value: '{"answer":"shipped Monday"}' });
    expect(scores.find((x) => x.dataType === "TEXT")).toMatchObject({ value: "tone is too formal", stringValue: "tone is too formal" });
  });
});

describe("online evaluators", () => {
  const prompt = "Is this answer helpful?\nQuestion: {{input}}\nAnswer: {{output}}";

  async function createEvaluator(body: Record<string, unknown>) {
    const res = await call("POST", "/v1/evaluators", { name: "helpful", prompt, scoreName: "helpfulness", delaySeconds: 0, ...body });
    expect(res.status).toBe(201);
    const row = await env.DB.prepare("SELECT * FROM evaluators WHERE id = ?").bind(res.json.id).first<Record<string, unknown>>();
    return rowToEvaluator(row!);
  }

  it("scores matching traces once, honours filter, and records errors", async () => {
    await seedTraces();
    const ev = await createEvaluator({ filter: { name: "support" } });
    const judge = new FakeJudge((req) => (req.messages[1]!.content.includes("refund") ? "not json" : '```json\n{"score": 0.8, "reasoning": "ok"}\n```'));

    const s1 = await runEvaluator(env as never, ev, judge, { since: "2026-01-01T00:00:00Z" });
    expect(s1).toMatchObject({ scored: 1, failed: 1, skipped: 0 });
    expect(judge.requests[0]!.messages[1]!.content).toContain("Question: where is my order?");

    const scores = (await call("GET", "/v1/scores?name=helpfulness")).json.scores;
    expect(scores).toHaveLength(1);
    expect(scores[0]).toMatchObject({ traceId: "t1", value: 0.8, source: "EVAL", comment: "ok", author: "evaluator:helpful" });

    // Later runs: t1 is done, t3 is filtered out, t2 is retried until MAX_ATTEMPTS (3) and then left alone.
    expect(await runEvaluator(env as never, ev, judge, { since: "2026-01-01T00:00:00Z" })).toMatchObject({ scored: 0, failed: 1 });
    expect(await runEvaluator(env as never, ev, judge, { since: "2026-01-01T00:00:00Z" })).toMatchObject({ scored: 0, failed: 1 });
    expect(await runEvaluator(env as never, ev, judge, { since: "2026-01-01T00:00:00Z" })).toMatchObject({ scored: 0, failed: 0 });

    const jobs = (await call("GET", `/v1/evaluators/${ev.id}/jobs?status=ERROR`)).json.jobs;
    expect(jobs).toEqual([expect.objectContaining({ traceId: "t2", attempts: 3, error: expect.stringContaining("no JSON object") })]);
    expect((await call("GET", "/v1/scores?name=helpfulness")).json.scores).toHaveLength(1);
  });

  it("retries a failed judge call and succeeds once the judge recovers", async () => {
    await seedTraces();
    const ev = await createEvaluator({ filter: { name: "other" } });
    let up = false;
    const judge = new FakeJudge(() => (up ? '{"score": 0.4}' : "503 upstream"));
    expect(await runEvaluator(env as never, ev, judge, { since: "2026-01-01T00:00:00Z" })).toMatchObject({ failed: 1 });
    up = true;
    expect(await runEvaluator(env as never, ev, judge, { since: "2026-01-01T00:00:00Z" })).toMatchObject({ scored: 1 });
    const job = (await call("GET", `/v1/evaluators/${ev.id}/jobs`)).json.jobs[0];
    expect(job).toMatchObject({ traceId: "t3", status: "COMPLETED", attempts: 2, error: null });
  });

  it("only evaluates new traces by default and respects the delay", async () => {
    await seedTraces();
    const ev = await createEvaluator({ delaySeconds: 60 });
    const judge = new FakeJudge(() => '{"score": 1}');
    // Seeded traces predate the evaluator → ignored without a backfill `since`.
    expect(await runEvaluator(env as never, ev, judge)).toMatchObject({ scored: 0 });

    // Timestamped after the evaluator was created, so it counts as a new trace.
    const fresh = new Date(Date.now() + 1_000).toISOString();
    await call("POST", "/v1/ingestion", { batch: [{ type: "trace-create", body: { id: "new", name: "support", timestamp: fresh } }] });
    expect(await runEvaluator(env as never, ev, judge)).toMatchObject({ scored: 0 }); // still within the 60s delay
    expect(await runEvaluator(env as never, ev, judge, { now: new Date(Date.now() + 30_000) })).toMatchObject({ scored: 0 });
    expect(await runEvaluator(env as never, ev, judge, { now: new Date(Date.now() + 120_000) })).toMatchObject({ scored: 1 });
  });

  it("samples deterministically", async () => {
    await seedTraces();
    const ev = await createEvaluator({ samplingRate: 0 });
    const s = await runEvaluator(env as never, ev, new FakeJudge(() => '{"score":1}'), { since: "2026-01-01T00:00:00Z" });
    expect(s).toMatchObject({ scored: 0, skipped: 3 });
    expect(sampleFraction("a", "b")).toBe(sampleFraction("a", "b"));
    const fracs = Array.from({ length: 2000 }, (_, i) => sampleFraction("ev", `trace-${i}`));
    const share = fracs.filter((f) => f < 0.25).length / fracs.length;
    expect(share).toBeGreaterThan(0.2);
    expect(share).toBeLessThan(0.3);
  });

  it("validates evaluator config and runs over HTTP with the configured judge", async () => {
    expect((await call("POST", "/v1/evaluators", { name: "x", prompt: "no vars", scoreName: "s" })).status).toBe(400);
    expect((await call("POST", "/v1/evaluators", { name: "x", prompt, scoreName: "s", samplingRate: 2 })).status).toBe(400);
    await seedTraces();
    const ev = await createEvaluator({});
    // The mock judge does not return JSON, so every job is recorded as an error, not thrown.
    const run = await call("POST", `/v1/evaluators/${ev.id}/run`, { since: "2026-01-01T00:00:00Z" });
    expect(run.status).toBe(200);
    expect(run.json).toMatchObject({ scored: 0, failed: 3 });
    expect((await call("PATCH", `/v1/evaluators/${ev.id}`, { enabled: false })).status).toBe(200);
    expect((await call("GET", "/v1/evaluators")).json.evaluators[0]).toMatchObject({ enabled: false, errors: 3 });
  });

  it("evaluates single observations (observation-level target) with type and model filters", async () => {
    await seedTraces();
    await call("POST", "/v1/ingestion", {
      batch: [
        { type: "generation-create", body: { id: "g2", traceId: "t2", model: "gpt-4o-mini", startTime: "2026-12-01T00:01:00Z", input: "refund?", output: "sure" } },
        { type: "span-create", body: { id: "s1", traceId: "t1", name: "lookup", startTime: "2026-12-01T00:00:00Z", input: "order 1", output: "found" } },
      ],
    });
    expect((await call("POST", "/v1/evaluators", { name: "bad", prompt, scoreName: "x", target: "span" })).status).toBe(400);
    expect((await call("POST", "/v1/evaluators", { name: "bad", prompt, scoreName: "x", target: "observation", filter: { observationType: "llm" } })).status).toBe(400);
    expect((await call("POST", "/v1/evaluators", { name: "bad", prompt, scoreName: "x", scoreDataType: "TEXT" })).status).toBe(400);

    const ev = await createEvaluator({
      name: "gen-quality", target: "observation", prompt: "Model {{model}} ({{type}}) answered {{output}} to {{input}}",
      filter: { observationType: "generation", model: "gpt-4o" },
    });
    expect(ev.target).toBe("observation");
    const judge = new FakeJudge(() => '{"score": 0.7, "reasoning": "fine"}');
    expect(await runEvaluator(env as never, ev, judge, { since: "2026-01-01T00:00:00Z" })).toMatchObject({ scored: 1, failed: 0 });
    expect(judge.requests[0]!.messages[1]!.content).toBe('Model gpt-4o (generation) answered shipped to [\n  {\n    "role": "user",\n    "content": "where is my order?"\n  }\n]');

    const score = (await call("GET", "/v1/scores?name=helpfulness")).json.scores[0];
    expect(score).toMatchObject({ traceId: "t1", observationId: "g1", value: 0.7, source: "EVAL" });
    const jobs = (await call("GET", `/v1/evaluators/${ev.id}/jobs`)).json.jobs;
    expect(jobs).toEqual([expect.objectContaining({ traceId: "t1", observationId: "g1", status: "COMPLETED" })]);
    // Done once: a second run finds nothing new.
    expect(await runEvaluator(env as never, ev, judge, { since: "2026-01-01T00:00:00Z" })).toMatchObject({ scored: 0, skipped: 0 });

    // Trace-level jobs and observation-level jobs for the same trace do not collide.
    const traceEv = await createEvaluator({ name: "trace-level", filter: { name: "support", tags: ["prod"] } });
    expect(await runEvaluator(env as never, traceEv, judge, { since: "2026-01-01T00:00:00Z" })).toMatchObject({ scored: 1 });
    expect((await call("GET", `/v1/evaluators/${traceEv.id}/jobs`)).json.jobs[0]).toMatchObject({ traceId: "t1", observationId: null });
  });

  it("parses judge replies by type and renders prompt variables", () => {
    expect(parseJudgeReply('{"score": "0.5"}', "NUMERIC").value).toBe(0.5);
    expect(parseJudgeReply('Sure! {"score": true, "reasoning": "r"}', "BOOLEAN")).toEqual({ value: true, reasoning: "r" });
    expect(parseJudgeReply('{"score": "good"}', "CATEGORICAL").value).toBe("good");
    expect(() => parseJudgeReply('{"score": "x"}', "NUMERIC")).toThrow(/not a number/);
    expect(renderPrompt("{{input}} / {{ output }} / {{unknown}}", { input: { q: 1 }, output: "a" }))
      .toBe('{\n  "q": 1\n} / a / {{unknown}}');
  });
});
