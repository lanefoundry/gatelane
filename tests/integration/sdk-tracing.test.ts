import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import {
  configureTracing,
  flushTracing,
  observe,
  shutdownTracing,
  startObservation,
  trace,
  updateCurrentObservation,
  updateCurrentTrace,
  wrapOpenAI,
} from "../../packages/gatelane-sdk/src/tracing.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };
let sent: Json[];

const toWorker = (async (url: RequestInfo | URL, init?: RequestInit) => {
  sent.push(JSON.parse(String(init?.body)));
  return worker.fetch(new Request(String(url), init), env as never, {} as never);
}) as typeof fetch;

beforeEach(() => {
  env = { DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {}, GATELANE_CAPTURE_TOKEN: TOKEN };
  sent = [];
  configureTracing({ endpoint: "http://local", token: TOKEN, fetchImpl: toWorker, flushIntervalMs: 0, environment: "test", release: "r1", onError: (e) => { throw e; } });
});
afterEach(() => shutdownTracing());

async function get(path: string) {
  const res = await worker.fetch(new Request(`http://local${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } }), env as never, {} as never);
  return (await res.json()) as Json;
}

/** A fake OpenAI client with the two methods the wrapper patches. */
function fakeOpenAI() {
  return {
    chat: {
      completions: {
        async create(body: Json) {
          if (body.stream) {
            return (async function* () {
              yield { choices: [{ delta: { content: "Your order " } }] };
              yield { choices: [{ delta: { content: "ships today." } }] };
              yield { choices: [], usage: { prompt_tokens: 30, completion_tokens: 4 } };
            })();
          }
          return { model: "gpt-5-mini-2026", choices: [{ message: { role: "assistant", content: "It ships today." } }], usage: { prompt_tokens: 120, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 100 } } };
        },
      },
    },
    responses: { async create() { return { model: "gpt-5", output_text: "ok", usage: { input_tokens: 5, output_tokens: 1 } }; } },
  };
}

describe("tracing SDK → Worker", () => {
  it("nests observations, records a guardrail, a generation and trace fields", async () => {
    const openai = wrapOpenAI(fakeOpenAI());
    const inputFilter = observe(async (q: string) => ({ blocked: /ignore previous/i.test(q) }), { name: "input-filter", asType: "guardrail" });
    const lookup = observe(async function getOrder(id: string) {
      updateCurrentObservation({ metadata: { cache: "miss" } });
      return { id, status: "shipped" };
    }, { asType: "tool" });

    const answer = await trace("support-chat", async (root) => {
      updateCurrentTrace({ tags: ["beta"] });
      if ((await inputFilter("Where is my order?")).blocked) return "no";
      await lookup("A-1");
      const r = (await openai.chat.completions.create({ model: "gpt-5-mini", temperature: 0.2, messages: [{ role: "user", content: "Where is my order?" }] })) as Json;
      expect(root.traceId).toMatch(/^[0-9a-f]{32}$/);
      return r.choices[0].message.content as string;
    }, { userId: "user-1", sessionId: "sess-1", input: "Where is my order?", metadata: { channel: "web" } });
    expect(answer).toBe("It ships today.");
    await flushTracing();

    expect(sent).toHaveLength(1);
    const traceId = sent[0].resourceSpans[0].scopeSpans[0].spans[0].traceId as string;
    const t = await get(`/v1/traces/${traceId}`);
    expect(t).toMatchObject({ name: "support-chat", userId: "user-1", sessionId: "sess-1", tags: ["beta"], input: "Where is my order?", output: "It ships today.", release: "r1", environment: "test" });
    expect(t.metadata).toMatchObject({ channel: "web" });

    const byName = Object.fromEntries(t.observations.map((o: Json) => [o.name, o]));
    const root = byName["support-chat"];
    expect(root.parentObservationId).toBeNull();
    for (const n of ["input-filter", "getOrder", "openai.chat.completions"]) expect(byName[n].parentObservationId).toBe(root.id);
    expect(byName["input-filter"]).toMatchObject({ type: "guardrail", input: "Where is my order?", output: { blocked: false } });
    expect(byName["getOrder"]).toMatchObject({ type: "tool", output: { id: "A-1", status: "shipped" } });
    expect(byName["getOrder"].metadata).toMatchObject({ cache: "miss" });
    const gen = byName["openai.chat.completions"];
    expect(gen).toMatchObject({ type: "generation", model: "gpt-5-mini-2026", modelParameters: { temperature: 0.2 }, output: { role: "assistant", content: "It ships today." } });
    expect(gen.input).toEqual([{ role: "user", content: "Where is my order?" }]);
    expect(gen.usage).toMatchObject({ input: 120, output: 8 });
    expect(gen.usageDetails).toMatchObject({ input: 20, input_cache_read: 100, output: 8 });

    // The guardrail's output becomes a guardrail.blocked score.
    const scores = (await get(`/v1/scores?name=guardrail.blocked`)).scores;
    expect(scores).toHaveLength(1);
    expect(scores[0]).toMatchObject({ traceId, observationId: byName["input-filter"].id, value: 0 });
  });

  it("records errors, streams and manual observations", async () => {
    const openai = wrapOpenAI(fakeOpenAI());
    const failing = observe(async () => { throw new Error("tool timed out"); }, { name: "slow-tool", asType: "tool" });
    let traceId = "";
    await trace("stream-chat", async (root) => {
      traceId = root.traceId;
      await expect(failing()).rejects.toThrow("tool timed out");
      const stream = (await openai.chat.completions.create({ model: "gpt-5-mini", stream: true, messages: [{ role: "user", content: "hi" }] })) as AsyncIterable<Json>;
      let text = "";
      for await (const chunk of stream) text += chunk.choices[0]?.delta?.content ?? "";
      expect(text).toBe("Your order ships today.");
      const manual = startObservation("rerank", { asType: "retriever", input: { k: 3 } });
      manual.end({ output: ["d1", "d2"] });
      await openai.responses.create({ model: "gpt-5", input: "x" });
    });
    await flushTracing();
    const t = await get(`/v1/traces/${traceId}`);
    const byName = Object.fromEntries(t.observations.map((o: Json) => [o.name, o]));
    expect(byName["slow-tool"]).toMatchObject({ level: "ERROR", statusMessage: "tool timed out" });
    expect(byName["openai.chat.completions"]).toMatchObject({ output: "Your order ships today.", usage: { input: 30, output: 4 } });
    expect(byName["rerank"]).toMatchObject({ type: "retriever", input: { k: 3 }, output: ["d1", "d2"] });
    expect(byName["openai.responses"]).toMatchObject({ type: "generation", model: "gpt-5", output: "ok", usage: { input: 5, output: 1 } });
  });

  it("does nothing when tracing is off, and never throws on export errors", async () => {
    configureTracing({ enabled: false });
    expect(await trace("x", async () => 1)).toBe(1);
    const errors: unknown[] = [];
    configureTracing({ endpoint: "http://local", token: "wrong", fetchImpl: toWorker, flushIntervalMs: 0, onError: (e) => errors.push(e) });
    expect(await observe(async () => 2, { name: "y" })()).toBe(2);
    await flushTracing();
    expect(String(errors[0])).toMatch(/HTTP 401/);
  });
});
