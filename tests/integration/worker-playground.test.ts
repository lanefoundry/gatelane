import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { compileMessages } from "../../apps/worker/src/playground-api.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown>;

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS),
    CAPTURES: { put: async () => undefined },
    GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: TOKEN,
    GATELANE_JUDGE_PROVIDER: "mock",
    GATELANE_JUDGE_MODEL: "mock-model",
  };
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}

describe("compileMessages", () => {
  it("fills variables, expands placeholders, and drops unfilled placeholders", () => {
    const messages = [
      { role: "system", content: "Help with {{topic}}. Unknown {{other}} stays." },
      { type: "placeholder", name: "history" },
      { type: "placeholder", name: "unused" },
      { role: "user", content: "{{ question }}" },
    ];
    expect(compileMessages(messages, { topic: "billing", question: "refund?" }, {
      history: [{ role: "user", content: "hi {{topic}}" }, { role: "assistant", content: "hello" }],
    })).toEqual([
      { role: "system", content: "Help with billing. Unknown {{other}} stays." },
      { role: "user", content: "hi billing" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "refund?" },
    ]);
  });

  it("rejects bad roles, contents and placeholder fills", () => {
    expect(() => compileMessages([])).toThrow(/non-empty/);
    expect(() => compileMessages([{ role: "function", content: "x" }])).toThrow(/role/);
    expect(() => compileMessages([{ role: "tool", content: "x" }])).toThrow(/toolCallId/);
    expect(() => compileMessages([{ role: "user", content: 1 }])).toThrow(/content/);
    expect(() => compileMessages([{ type: "placeholder", name: "h" }], {}, { h: "nope" })).toThrow(/array/);
  });
});

describe("POST /v1/playground/run", () => {
  it("runs against the mock provider and validates parameters", async () => {
    expect((await call("GET", "/v1/playground/config")).json).toEqual({ provider: "mock", defaultModel: "mock-model", configured: true, connections: [] });
    const res = await call("POST", "/v1/playground/run", {
      messages: [{ role: "user", content: "Where is order {{order}}?" }], variables: { order: "A1" }, temperature: 0.3,
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ provider: "mock", model: "mock-model", finishReason: "stop", error: null });
    expect(JSON.parse(res.json.output).echo).toBe("Where is order A1?");
    expect(res.json.messages).toEqual([{ role: "user", content: "Where is order A1?" }]);

    expect((await call("POST", "/v1/playground/run", { messages: [{ role: "user", content: "x" }], temperature: 5 })).status).toBe(400);
    expect((await call("POST", "/v1/playground/run", { messages: "x" })).status).toBe(400);
    expect((await call("POST", "/v1/playground/run", { messages: [{ role: "user", content: "x" }] }, { Authorization: "Bearer nope" })).status).toBe(401);
  });

  it("expands prompt references before filling variables", async () => {
    await call("POST", "/v1/prompts", { name: "persona", prompt: "You are Gate for {{shop}}.", labels: ["production"] });
    const res = await call("POST", "/v1/playground/run", {
      messages: [{ role: "system", content: "@@@langfusePrompt:name=persona|label=production@@@ Be brief." }, { role: "user", content: "hi" }],
      variables: { shop: "Acme" },
    });
    expect(res.status).toBe(200);
    expect(res.json.messages[0]).toEqual({ role: "system", content: "You are Gate for Acme. Be brief." });
    const missing = await call("POST", "/v1/playground/run", { messages: [{ role: "user", content: "@@@langfusePrompt:name=nope@@@" }] });
    expect(missing.status).toBe(400);
  });

  describe("with an OpenAI-compatible provider", () => {
    const realFetch = globalThis.fetch;
    let sent: Json[] = [];
    let fail = false;
    beforeEach(() => {
      env.GATELANE_JUDGE_PROVIDER = "openai";
      env.GATELANE_JUDGE_API_KEY = "sk-test";
      env.GATELANE_JUDGE_BASE_URL = "http://llm.test";
      sent = [];
      fail = false;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.startsWith("http://llm.test")) return realFetch(input, init);
        sent.push(JSON.parse(String(init?.body)));
        if (fail) return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
        return new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "Your order shipped." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 50 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;
    });
    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    it("sends the compiled request, prices with custom model prices, and surfaces upstream errors", async () => {
      await call("POST", "/v1/model-prices", { modelPattern: "^my-model$", inputPerMillion: 2, outputPerMillion: 10 });
      const res = await call("POST", "/v1/playground/run", {
        model: "my-model", temperature: 0.7, maxTokens: 300, seed: 3,
        messages: [{ role: "system", content: "Be brief about {{topic}}." }, { role: "user", content: "status?" }],
        variables: { topic: "shipping" },
      });
      expect(res.status).toBe(200);
      expect(sent[0]).toMatchObject({
        model: "my-model", temperature: 0.7, max_tokens: 300, seed: 3,
        messages: [{ role: "system", content: "Be brief about shipping." }, { role: "user", content: "status?" }],
      });
      expect(res.json).toMatchObject({ output: "Your order shipped.", provider: "openai", tokensIn: 1000, tokensOut: 50 });
      expect(res.json.costUsd).toBeCloseTo(1000 * 2e-6 + 50 * 10e-6);

      fail = true;
      const err = await call("POST", "/v1/playground/run", { model: "my-model", messages: [{ role: "user", content: "x" }] });
      expect(err.status).toBe(502);
      expect(err.json.error).toContain("rate limited");
    });

    it("reports a missing API key as not configured", async () => {
      env.GATELANE_JUDGE_API_KEY = "";
      expect((await call("GET", "/v1/playground/config")).json.configured).toBe(false);
      const res = await call("POST", "/v1/playground/run", { messages: [{ role: "user", content: "x" }] });
      expect(res.status).toBe(503);
      expect(res.json.error).toContain("GATELANE_JUDGE_API_KEY");
    });
  });
});
