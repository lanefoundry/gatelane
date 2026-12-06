import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { LangfuseClient } from "@langfuse/client";
import worker from "../../apps/worker/src/worker.js";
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

const create = (body: Record<string, unknown>) => call("POST", "/v1/prompts", body);

describe("prompt versions and labels", () => {
  it("versions immutably, resolves labels like Langfuse, and moves labels between versions", async () => {
    const v1 = await create({ name: "support", prompt: "Hi {{name}}", labels: ["production"], config: { model: "gpt-4o" }, tags: ["cs"] });
    expect(v1.status).toBe(200);
    expect(v1.json).toMatchObject({ name: "support", version: 1, type: "text", labels: ["production", "latest"], tags: ["cs"], config: { model: "gpt-4o" } });
    const v2 = await create({ name: "support", prompt: "Hello {{name}}", commitMessage: "warmer" });
    expect(v2.json).toMatchObject({ version: 2, labels: ["latest"], tags: ["cs"], commitMessage: "warmer" });

    // No label/version → production; latest → highest; explicit version.
    expect((await call("GET", "/v1/prompts/support")).json).toMatchObject({ version: 1, prompt: "Hi {{name}}" });
    expect((await call("GET", "/v1/prompts/support?label=latest")).json).toMatchObject({ version: 2 });
    expect((await call("GET", "/v1/prompts/support?version=2")).json).toMatchObject({ version: 2 });
    // Missing label is a 404, never a fallback; label + version is a 400.
    expect((await call("GET", "/v1/prompts/support?label=staging")).status).toBe(404);
    expect((await call("GET", "/v1/prompts/support?label=production&version=1")).status).toBe(400);
    expect((await call("GET", "/v1/prompts/nope")).status).toBe(404);

    // Promote v2: production moves off v1.
    const patched = await call("PATCH", "/v1/prompts/support/versions/2", { newLabels: ["production", "staging"] });
    expect(patched.json.labels.sort()).toEqual(["latest", "production", "staging"]);
    expect((await call("GET", "/v1/prompts/support?version=1")).json.labels).toEqual([]);
    expect((await call("GET", "/v1/prompts/support")).json.version).toBe(2);
    // Rollback = move production back; removeLabels drops staging.
    await call("PATCH", "/v1/prompts/support/versions/1", { newLabels: ["production"] });
    await call("PATCH", "/v1/prompts/support/versions/2", { removeLabels: ["staging"] });
    expect((await call("GET", "/v1/prompts/support")).json.version).toBe(1);
    expect((await call("GET", "/v1/prompts/support?label=staging")).status).toBe(404);
  });

  it("rejects reserved labels, type changes, bad chat messages and bad names", async () => {
    expect((await create({ name: "p", prompt: "x", labels: ["latest"] })).status).toBe(400);
    expect((await create({ name: "", prompt: "x" })).status).toBe(400);
    expect((await create({ name: "c", type: "chat", prompt: [{ role: "user" }] })).status).toBe(400);
    expect((await create({ name: "c", type: "chat", prompt: [{ role: "system", content: "s" }, { type: "placeholder", name: "history" }] })).status).toBe(200);
    expect((await create({ name: "c", type: "text", prompt: "now text" })).status).toBe(400);
    expect((await call("PATCH", "/v1/prompts/c/versions/1", { newLabels: ["latest"] })).status).toBe(400);
    expect((await call("PATCH", "/v1/prompts/c/versions/9", { newLabels: ["x"] })).status).toBe(404);
  });

  it("resolves prompt references, reports the graph, and stops cycles", async () => {
    await create({ name: "persona", prompt: "You are Gate, a careful assistant.", labels: ["production"] });
    await create({ name: "persona", prompt: "You are Gate v2." });
    await create({ name: "rules", prompt: "@@@langfusePrompt:name=persona|version=2@@@ Never share secrets.", labels: ["production"] });
    await create({
      name: "agent", type: "chat", labels: ["production"],
      prompt: [{ role: "system", content: "@@@langfusePrompt:name=persona|label=production@@@\n@@@langfusePrompt:name=rules|label=production@@@" }],
    });

    const agent = (await call("GET", "/v1/prompts/agent")).json;
    expect(agent.prompt[0].content).toBe("You are Gate, a careful assistant.\nYou are Gate v2. Never share secrets.");
    expect(agent.resolutionGraph.dependencies).toEqual([
      { parent: { name: "agent", version: 1 }, child: { name: "persona", version: 1 } },
      { parent: { name: "agent", version: 1 }, child: { name: "rules", version: 1 } },
      { parent: { name: "rules", version: 1 }, child: { name: "persona", version: 2 } },
    ]);
    const raw = (await call("GET", "/v1/prompts/agent?resolve=false")).json;
    expect(raw.prompt[0].content).toContain("@@@langfusePrompt:name=persona");
    expect(raw.resolutionGraph).toBeNull();

    // Only text prompts can be referenced; cycles are rejected.
    await create({ name: "uses-chat", prompt: "@@@langfusePrompt:name=agent|version=1@@@", labels: ["production"] });
    expect((await call("GET", "/v1/prompts/uses-chat")).status).toBe(400);
    await create({ name: "a", prompt: "@@@langfusePrompt:name=b|label=production@@@", labels: ["production"] });
    await create({ name: "b", prompt: "@@@langfusePrompt:name=a|label=production@@@", labels: ["production"] });
    const cyc = await call("GET", "/v1/prompts/a");
    expect(cyc.status).toBe(400);
    expect(cyc.json.error).toContain("circular");
  });

  it("lists with filters and pagination, and deletes by version, label or name", async () => {
    await create({ name: "one", prompt: "1", labels: ["production"], tags: ["x"] });
    await create({ name: "one", prompt: "1b", config: { temperature: 0 } });
    await create({ name: "two", prompt: "2", tags: ["y"] });
    await create({ name: "team/three", prompt: "3", labels: ["staging"] });

    const all = (await call("GET", "/v1/prompts?limit=2")).json;
    expect(all.meta).toEqual({ page: 1, limit: 2, totalItems: 3, totalPages: 2 });
    const one = (await call("GET", "/v1/prompts?name=one")).json.data[0];
    expect(one).toMatchObject({ name: "one", type: "text", versions: [1, 2], labels: ["latest", "production"], tags: ["x"], lastConfig: { temperature: 0 } });
    expect((await call("GET", "/v1/prompts?tag=y")).json.data.map((p: Json) => p.name)).toEqual(["two"]);
    expect((await call("GET", "/v1/prompts?label=staging")).json.data.map((p: Json) => p.name)).toEqual(["team/three"]);

    // Folder names are URL-encoded in the path.
    expect((await call("GET", `/v1/prompts/${encodeURIComponent("team/three")}?label=staging`)).json).toMatchObject({ name: "team/three", prompt: "3" });

    expect((await call("DELETE", "/v1/prompts/one?version=2")).status).toBe(204);
    expect((await call("GET", "/v1/prompts/one?label=latest")).json.version).toBe(1);
    expect((await call("DELETE", "/v1/prompts/one?label=production")).status).toBe(204);
    expect((await call("GET", "/v1/prompts/one?label=latest")).status).toBe(404);
    expect((await call("DELETE", "/v1/prompts/two")).status).toBe(204);
    expect((await call("DELETE", "/v1/prompts/two")).status).toBe(404);
  });

  it("reports per-version metrics from linked generations and their scores", async () => {
    await create({ name: "answer", prompt: "a", labels: ["production"] });
    await create({ name: "answer", prompt: "b" });
    const gen = (id: string, version: number, ms: number) => ({
      type: "generation-create",
      body: {
        id, traceId: `t-${id}`, name: "llm", model: "custom", promptName: "answer", promptVersion: version,
        startTime: "2026-12-01T00:00:00.000Z", endTime: new Date(Date.parse("2026-12-01T00:00:00.000Z") + ms).toISOString(),
        usage: { input: 100, output: 10 }, costDetails: { total: 0.01 },
      },
    });
    await call("POST", "/v1/ingestion", { batch: [gen("g1", 1, 100), gen("g2", 1, 300), gen("g3", 1, 200), gen("g4", 2, 50)] });
    for (const [id, v] of [["g1", 0.2], ["g2", 0.6], ["g4", 1]] as const) {
      await call("POST", "/v1/scores", { traceId: `t-${id}`, observationId: id, name: "quality", value: v });
    }
    const metrics = (await call("GET", "/v1/prompts/answer/metrics")).json.metrics;
    expect(metrics[0]).toMatchObject({ version: 2, generations: 1, medianLatencyMs: 50, scores: [{ name: "quality", median: 1, count: 1 }] });
    expect(metrics[1]).toMatchObject({ version: 1, generations: 3, medianLatencyMs: 200, tokensIn: 300, tokensOut: 30, scores: [{ name: "quality", median: 0.4, count: 2 }] });
    expect(metrics[1].costUsd).toBeCloseTo(0.03);
    expect((await call("GET", "/v1/prompts/answer/versions")).json.versions.map((v: Json) => v.version)).toEqual([2, 1]);
  });

  it("requires the token", async () => {
    expect((await call("GET", "/v1/prompts", undefined, { Authorization: "Bearer nope" })).status).toBe(401);
    expect((await call("GET", "/api/public/v2/prompts", undefined, { Authorization: "" })).status).toBe(401);
  });
});

describe("official Langfuse JS client (@langfuse/client) against gatelane", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    // Route the client's requests to the worker in-process.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      return worker.fetch(req, env as never, {} as never);
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const client = () => new LangfuseClient({ publicKey: "pk-lf-gatelane", secretKey: TOKEN, baseUrl: "http://gatelane.test" });

  it("creates, fetches, compiles, promotes and deletes prompts", async () => {
    const lf = client();
    const created = await lf.prompt.create({ name: "team/greeting", prompt: "Hi {{name}}, welcome to {{product}}.", labels: ["production"], config: { temperature: 0.3 } });
    expect(created.version).toBe(1);
    await lf.prompt.create({ name: "team/greeting", prompt: "Hello {{name}}!" });

    const prod = await lf.prompt.get("team/greeting", { cacheTtlSeconds: 0 });
    expect(prod.version).toBe(1);
    expect(prod.compile({ name: "Ada", product: "gatelane" })).toBe("Hi Ada, welcome to gatelane.");
    expect(prod.config).toEqual({ temperature: 0.3 });
    expect((await lf.prompt.get("team/greeting", { label: "latest", cacheTtlSeconds: 0 })).version).toBe(2);

    await lf.prompt.update({ name: "team/greeting", version: 2, newLabels: ["production"] });
    expect((await lf.prompt.get("team/greeting", { cacheTtlSeconds: 0 })).prompt).toBe("Hello {{name}}!");

    const chat = await lf.prompt.create({
      name: "chat-agent", type: "chat", labels: ["production"],
      prompt: [{ role: "system", content: "You help with {{topic}}." }, { type: "placeholder", name: "history" }],
    });
    expect(chat.type).toBe("chat");
    const fetched = await lf.prompt.get("chat-agent", { type: "chat", cacheTtlSeconds: 0 });
    expect(fetched.compile({ topic: "billing" }, { history: [{ role: "user", content: "hi" }] })).toEqual([
      { role: "system", content: "You help with billing." },
      { role: "user", content: "hi" },
    ]);

    await lf.prompt.delete("chat-agent");
    expect((await call("GET", "/v1/prompts/chat-agent")).status).toBe(404);
  });
});
