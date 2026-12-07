import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const ADMIN = "admin-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
const KEY = "a".repeat(64);
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS),
    CAPTURES: { put: async () => undefined },
    GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: TOKEN,
    GATELANE_ADMIN_TOKEN: ADMIN,
    GATELANE_ENCRYPTION_KEY: KEY,
    GATELANE_WEBHOOK_BACKOFF_MS: "1",
  };
});
afterEach(() => vi.restoreAllMocks());

async function call(method: string, path: string, body?: unknown, token = TOKEN) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}
const create = (body: Record<string, unknown>, token = TOKEN) => call("POST", "/v1/prompts", body, token);

/** Capture outbound requests; `status` decides each response. */
function stubFetch(status: (url: string, n: number) => number = () => 200) {
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    sent.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body) });
    const code = status(url, sent.length);
    return new Response(code === 204 ? null : "ok", { status: code });
  });
  return sent;
}

describe("protected prompt labels", () => {
  it("only the admin token may set, move, remove or delete a protected label", async () => {
    expect((await create({ name: "support", prompt: "v1", labels: ["production"] })).status).toBe(200);
    expect((await call("POST", "/v1/prompt-protected-labels", { label: "production" })).status).toBe(403);
    expect((await call("POST", "/v1/prompt-protected-labels", { label: "latest" }, ADMIN)).status).toBe(400);
    expect((await call("POST", "/v1/prompt-protected-labels", { label: "production" }, ADMIN)).json.labels).toEqual(["production"]);
    expect((await call("GET", "/v1/prompt-protected-labels")).json).toEqual({ labels: ["production"], admin: false });

    // A member can still version and use other labels.
    expect((await create({ name: "support", prompt: "v2", labels: ["staging"] })).status).toBe(200);
    const denied = await create({ name: "support", prompt: "v3", labels: ["production"] });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toMatch(/"production" protected/);
    expect((await call("PATCH", "/v1/prompts/support/versions/2", { newLabels: ["production"] })).status).toBe(403);
    expect((await call("PATCH", "/v1/prompts/support/versions/1", { removeLabels: ["production"] })).status).toBe(403);
    expect((await call("DELETE", "/v1/prompts/support?version=1")).status).toBe(403);
    expect((await call("DELETE", "/v1/prompts/support")).status).toBe(403);
    expect((await call("DELETE", "/v1/prompts/support?version=2")).status).toBe(204);
    // Langfuse SDK routes enforce it too (Basic auth with the member secret).
    const basic = await worker.fetch(new Request("http://local/api/public/v2/prompts/support/versions/1", {
      method: "PATCH", headers: { Authorization: `Basic ${btoa(`pk:${TOKEN}`)}`, "content-type": "application/json" },
      body: JSON.stringify({ newLabels: [], removeLabels: ["production"] }),
    }), env as never, {} as never);
    expect(basic.status).toBe(403);

    // The admin can, and the admin token works wherever the capture token does.
    // Version 2 was deleted, so the next version number is 2 again (MAX + 1).
    expect((await create({ name: "support", prompt: "v3", labels: ["production"] }, ADMIN)).json.version).toBe(2);
    expect((await call("GET", "/v1/prompts/support", undefined, ADMIN)).json.prompt).toBe("v3");
    expect((await call("DELETE", "/v1/prompt-protected-labels/production", undefined, ADMIN)).status).toBe(204);
    expect((await call("PATCH", "/v1/prompts/support/versions/1", { newLabels: ["production"] })).status).toBe(200);
  });
});

describe("prompt automations", () => {
  it("signs Langfuse-shaped webhooks for created and updated versions, and logs executions", async () => {
    const sent = stubFetch();
    const res = await call("POST", "/v1/prompt-automations", {
      name: "ci", events: ["created", "updated"], promptNames: ["support"],
      action: { type: "webhook", url: "https://hooks.example.com/prompts", headers: { "x-team": "cs" } },
    });
    expect(res.status).toBe(201);
    const { id, secret } = res.json;
    expect(secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    // The secret is stored encrypted and never listed again.
    const stored = await env.DB.prepare("SELECT secret_enc FROM prompt_automations WHERE id = ?").bind(id).first<{ secret_enc: string }>();
    expect(stored!.secret_enc).toMatch(/^v1:/);
    expect(stored!.secret_enc).not.toContain(secret);
    const listed = (await call("GET", "/v1/prompt-automations")).json.automations[0];
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(listed.action.secretPreview).toBe(`${secret.slice(0, 4)}…${secret.slice(-4)}`);

    await create({ name: "support", prompt: "Hi {{name}}", labels: ["production"], commitMessage: "first" });
    await create({ name: "other", prompt: "not watched" });
    expect(sent).toHaveLength(1);
    const first = sent[0]!;
    expect(first.url).toBe("https://hooks.example.com/prompts");
    expect(first.headers["x-team"]).toBe("cs");
    const body = JSON.parse(first.body);
    expect(body).toMatchObject({ type: "prompt-version", apiVersion: "v1", action: "created",
      prompt: { name: "support", version: 1, labels: ["production", "latest"], prompt: "Hi {{name}}", type: "text", commitMessage: "first" } });
    // Verify exactly as Langfuse's documented receiver does.
    const [tPair, vPair] = first.headers["x-langfuse-signature"]!.split(",");
    const t = tPair!.split("=")[1];
    expect(vPair!.split("=")[1]).toBe(createHmac("sha256", secret).update(`${t}.${first.body}`, "utf8").digest("hex"));

    // v2 takes "latest" from v1: created for v2, updated for v1.
    await create({ name: "support", prompt: "Hello {{name}}" });
    // Webhooks go out in parallel, so compare without relying on arrival order.
    const byVersion = (a: unknown[], b: unknown[]) => Number(b[1]) - Number(a[1]);
    expect(sent.slice(1).map((s) => [JSON.parse(s.body).action, JSON.parse(s.body).prompt.version]).sort(byVersion)).toEqual([["created", 2], ["updated", 1]]);
    // Promoting v2 moves production: one event for the version gaining it, one for the version losing it.
    await call("PATCH", "/v1/prompts/support/versions/2", { newLabels: ["production"] });
    const promo = sent.slice(3).map((s) => JSON.parse(s.body));
    expect(promo.map((p) => [p.action, p.prompt.version, p.prompt.labels]).sort(byVersion)).toEqual([
      ["updated", 2, ["production", "latest"]],
      ["updated", 1, []],
    ]);
    // "deleted" is not subscribed.
    await call("DELETE", "/v1/prompts/support?version=1");
    expect(sent).toHaveLength(5);

    const execs = (await call("GET", `/v1/prompt-automations/${id}/executions`)).json.executions;
    expect(execs).toHaveLength(5);
    expect(execs.every((e: Json) => e.status === "success" && e.httpStatus === 200 && e.attempts === 1)).toBe(true);

    // Rotating the secret signs with the new one; disabling stops deliveries.
    const rotated = (await call("POST", `/v1/prompt-automations/${id}/rotate-secret`)).json.secret;
    expect(rotated).not.toBe(secret);
    expect((await call("POST", `/v1/prompt-automations/${id}/test`)).json).toMatchObject({ status: "success", httpStatus: 200 });
    const testCall = sent[5]!;
    const ts = testCall.headers["x-langfuse-signature"]!.split(",")[0]!.split("=")[1];
    expect(testCall.headers["x-langfuse-signature"]).toContain(createHmac("sha256", rotated).update(`${ts}.${testCall.body}`).digest("hex"));
    await call("PATCH", `/v1/prompt-automations/${id}`, { enabled: false });
    await create({ name: "support", prompt: "v3" });
    expect(sent).toHaveLength(6);
  });

  it("retries 5xx and network errors, not other 4xx", async () => {
    stubFetch((url) => (url.includes("flaky") ? 503 : 404));
    await call("POST", "/v1/prompt-automations", { name: "flaky", events: ["created"], action: { type: "webhook", url: "https://flaky.example.com/h" } });
    await call("POST", "/v1/prompt-automations", { name: "gone", events: ["created"], action: { type: "webhook", url: "https://gone.example.com/h" } });
    await create({ name: "p", prompt: "x" });
    const list = (await call("GET", "/v1/prompt-automations")).json.automations;
    const byName = Object.fromEntries(list.map((a: Json) => [a.name, a]));
    const flaky = (await call("GET", `/v1/prompt-automations/${byName.flaky.id}/executions`)).json.executions[0];
    const gone = (await call("GET", `/v1/prompt-automations/${byName.gone.id}/executions`)).json.executions[0];
    expect(flaky).toMatchObject({ status: "error", httpStatus: 503, attempts: 3 });
    expect(gone).toMatchObject({ status: "error", httpStatus: 404, attempts: 1 });
    expect(byName.flaky.lastExecution).toMatchObject({ status: "error", httpStatus: 503 });
  });

  it("triggers a GitHub repository_dispatch with the prompt as client_payload", async () => {
    const sent = stubFetch(() => 204);
    const token = "gl-canary-fake-github-token-0001";
    const res = await call("POST", "/v1/prompt-automations", {
      name: "gh", events: ["created", "updated", "deleted"],
      action: { type: "github-dispatch", repository: "acme/prompts", token },
    });
    expect(res.status).toBe(201);
    expect(res.json.secret).toBeUndefined();
    expect(JSON.stringify(res.json)).not.toContain(token);
    expect(res.json.action).toMatchObject({ type: "github-dispatch", url: "https://api.github.com/repos/acme/prompts/dispatches", eventType: "langfuse-prompt-update" });

    await create({ name: "movie-critic", prompt: "Rate {{movie}}", labels: ["production"] });
    await call("DELETE", "/v1/prompts/movie-critic");
    expect(sent).toHaveLength(2);
    expect(sent[0]!.url).toBe("https://api.github.com/repos/acme/prompts/dispatches");
    expect(sent[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(sent[0]!.headers.accept).toBe("application/vnd.github+json");
    const body = JSON.parse(sent[0]!.body);
    expect(body).toMatchObject({ event_type: "langfuse-prompt-update", client_payload: { action: "created", prompt: { name: "movie-critic", version: 1, labels: ["production", "latest"] } } });
    expect(JSON.parse(sent[1]!.body).client_payload).toMatchObject({ action: "deleted", prompt: { name: "movie-critic", version: 1 } });
  });

  it("validates input and needs an encryption key", async () => {
    const bad = (action: Json, extra: Json = {}) => call("POST", "/v1/prompt-automations", { name: "x", events: ["created"], action, ...extra });
    expect((await bad({ type: "webhook", url: "http://example.com" })).status).toBe(400);
    expect((await bad({ type: "webhook", url: "https://example.com", headers: { Authorization: "x" } })).status).toBe(400);
    expect((await bad({ type: "github-dispatch", repository: "nope", token: "t" })).status).toBe(400);
    expect((await bad({ type: "email" })).status).toBe(400);
    expect((await bad({ type: "webhook", url: "https://example.com" }, { events: ["moved"] })).status).toBe(400);
    expect((await bad({ type: "webhook", url: "http://localhost:9999/h" })).status).toBe(201);
    delete env.GATELANE_ENCRYPTION_KEY;
    const res = await bad({ type: "webhook", url: "https://example.com" });
    expect(res.status).toBe(503);
    expect(res.json.error).toMatch(/GATELANE_ENCRYPTION_KEY/);
  });
});

describe("v3 prompt list", () => {
  it("returns latest and production versions, filters on any version, and pages with a cursor", async () => {
    await create({ name: "tools/search/description", prompt: "a", labels: ["production"], tags: ["tools"], config: { model: "gpt-5" } });
    await create({ name: "tools/search/description", prompt: "b" });
    await create({ name: "tools/fetch/description", prompt: "c", tags: ["tools"] });
    await create({ name: "chat/support", type: "chat", prompt: [{ role: "system", content: "hi" }], labels: ["staging"] });

    const all = (await call("GET", "/api/public/v3/prompts?limit=2")).json;
    expect(all.meta.limit).toBe(2);
    expect(all.data.map((p: Json) => p.name)).toEqual(["chat/support", "tools/fetch/description"]);
    const page2 = (await call("GET", `/api/public/v3/prompts?limit=2&cursor=${encodeURIComponent(all.meta.cursor)}`)).json;
    expect(page2.meta.cursor).toBeUndefined();
    expect(page2.data).toEqual([expect.objectContaining({
      name: "tools/search/description", type: "text", tags: ["tools"], latestVersion: 2, productionVersion: 1,
      productionVersionCreatedAt: expect.any(String), latestVersionCreatedAt: expect.any(String),
    })]);
    expect(all.data[0]).toMatchObject({ type: "chat", productionVersion: null, productionVersionCreatedAt: null });

    const names = async (qs: string) => (await call("GET", `/api/public/v3/prompts?${qs}`)).json.data.map((p: Json) => p.name).sort();
    expect(await names("label=production")).toEqual(["tools/search/description"]);
    expect(await names("label=latest&tag=tools")).toEqual(["tools/fetch/description", "tools/search/description"]);
    expect(await names("version=2")).toEqual(["tools/search/description"]);
    const filter = (f: Json) => names(`filter=${encodeURIComponent(JSON.stringify(f))}`);
    expect(await filter([{ type: "string", column: "name", operator: "starts with", value: "tools/" },
      { type: "string", column: "name", operator: "ends with", value: "/description" }])).toEqual(["tools/fetch/description", "tools/search/description"]);
    expect(await filter([{ type: "string", column: "name", operator: "contains", value: "S_ARCH" }])).toEqual(["tools/search/description"]);
    expect(await filter([{ type: "stringOptions", column: "type", operator: "any of", value: ["chat"] }])).toEqual(["chat/support"]);
    expect(await filter([{ type: "arrayOptions", column: "labels", operator: "none of", value: ["latest"] }])).toEqual(["tools/search/description"]);
    expect(await filter([{ type: "stringObject", column: "config", key: "model", operator: "=", value: "gpt-5" }])).toEqual(["tools/search/description"]);
    expect(await filter([{ type: "stringObject", column: "config", key: "model", operator: "is not set", value: "" }])).toEqual(
      ["chat/support", "tools/fetch/description", "tools/search/description"]);
    expect(await filter([])).toHaveLength(3);

    expect((await call("GET", "/api/public/v3/prompts?filter=nope")).status).toBe(400);
    expect((await call("GET", `/api/public/v3/prompts?filter=${encodeURIComponent('[{"type":"number","column":"version","operator":"~","value":1}]')}`)).status).toBe(400);
    expect((await call("GET", "/api/public/v3/prompts?cursor=%%%")).status).toBe(400);
    expect((await call("GET", "/api/public/v3/prompts", undefined, "wrong")).status).toBe(401);
  });
});
