/**
 * Prompt automations (P4): when a prompt version is created, updated (labels
 * or tags moved) or deleted, POST a Langfuse-shaped webhook or trigger a
 * GitHub `repository_dispatch`.
 *
 * Webhooks carry Langfuse's payload and `x-langfuse-signature:
 * t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`, so receivers written
 * for Langfuse verify gatelane unchanged. A GitHub dispatch sends
 * `{ event_type, client_payload: <the same payload> }`; a workflow can test,
 * deploy or commit the prompt to the repository from there.
 *
 * Secrets (webhook signing secret, GitHub token) are stored with AES-GCM
 * (`secrets.ts`). Deliveries retry up to 3 times with backoff and are logged in
 * `prompt_automation_executions`.
 *
 *   GET    /prompt-automations
 *   POST   /prompt-automations                 { name, events, promptNames?, action: { type, ... } }
 *   PATCH  /prompt-automations/:id             { name?, events?, promptNames?, enabled?, headers? }
 *   DELETE /prompt-automations/:id
 *   POST   /prompt-automations/:id/rotate-secret   webhook only; returns the new secret once
 *   POST   /prompt-automations/:id/test        send a test event now
 *   GET    /prompt-automations/:id/executions
 */
import { Hono } from "hono";
import type { Env } from "./types.js";
import type { Context } from "hono";
import { projectOf, requireProject, type AppEnv } from "./auth.js";
import { ValidationError } from "./tracing-store.js";
import { EncryptionUnavailable, decryptSecret, encryptSecret, maskSecret } from "./secrets.js";
import type { PromptRecord } from "./prompts-store.js";

export type PromptAction = "created" | "updated" | "deleted";
const ACTIONS: PromptAction[] = ["created", "updated", "deleted"];
const MAX_ATTEMPTS = 3;
const DEFAULT_EVENT_TYPE = "langfuse-prompt-update";

type Row = Record<string, unknown>;

interface Automation {
  id: string;
  name: string;
  events: PromptAction[];
  promptNames: string[] | null;
  actionType: "webhook" | "github-dispatch";
  url: string;
  headers: Record<string, string>;
  eventType: string | null;
  secretEnc: string;
  enabled: boolean;
}

function parse<T>(v: unknown, fallback: T): T {
  if (typeof v !== "string") return fallback;
  try { return JSON.parse(v) as T; } catch { return fallback; }
}

function toAutomation(r: Row): Automation {
  return {
    id: String(r.id), name: String(r.name), events: parse(r.events, []), promptNames: parse(r.prompt_names, null),
    actionType: r.action_type as Automation["actionType"], url: String(r.url), headers: parse(r.headers, {}),
    eventType: (r.event_type as string | null) ?? null, secretEnc: String(r.secret_enc), enabled: Number(r.enabled) === 1,
  };
}

/** Langfuse's prompt-version webhook payload. */
export function promptPayload(action: PromptAction, p: PromptRecord, eventId: string, ts: string, projectId: string) {
  return {
    id: eventId,
    timestamp: ts,
    type: "prompt-version",
    apiVersion: "v1",
    action,
    prompt: {
      id: p.id, name: p.name, version: p.version, projectId, labels: p.labels, prompt: p.prompt, type: p.type,
      config: p.config, commitMessage: p.commitMessage, tags: p.tags, createdAt: p.createdAt, updatedAt: p.updatedAt,
    },
  };
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signatureHeader(secret: string, body: string, unixSeconds: number): Promise<string> {
  return `t=${unixSeconds},v1=${await hmacHex(secret, `${unixSeconds}.${body}`)}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function deliver(env: Env, a: Automation, payload: ReturnType<typeof promptPayload>): Promise<void> {
  const base = Number(env.GATELANE_WEBHOOK_BACKOFF_MS ?? 1000);
  let attempts = 0;
  let httpStatus: number | null = null;
  let error: string | null = null;
  let secret: string;
  try {
    secret = await decryptSecret(env, a.secretEnc);
  } catch (e) {
    secret = "";
    error = `cannot decrypt the stored secret: ${String((e as Error).message ?? e)}`;
  }
  while (secret && attempts < MAX_ATTEMPTS) {
    if (attempts > 0) await sleep(base * 4 ** (attempts - 1));
    attempts++;
    try {
      let res: Response;
      if (a.actionType === "webhook") {
        const body = JSON.stringify(payload);
        res = await fetch(a.url, {
          method: "POST",
          headers: {
            ...a.headers,
            "Content-Type": "application/json",
            "User-Agent": "gatelane/1.0",
            "x-langfuse-signature": await signatureHeader(secret, body, Math.floor(Date.now() / 1000)),
          },
          body,
        });
      } else {
        res = await fetch(a.url, {
          method: "POST",
          headers: {
            ...a.headers,
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${secret}`,
            "Content-Type": "application/json",
            "User-Agent": "gatelane/1.0",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({ event_type: a.eventType ?? DEFAULT_EVENT_TYPE, client_payload: payload }),
        });
      }
      httpStatus = res.status;
      if (res.ok) { error = null; break; }
      error = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
      // 4xx other than 408 / 429 will not succeed on retry.
      if (res.status < 500 && res.status !== 408 && res.status !== 429) break;
    } catch (e) {
      httpStatus = null;
      error = String((e as Error).message ?? e).slice(0, 300);
    }
  }
  await env.DB.prepare(
    `INSERT INTO prompt_automation_executions (id, automation_id, event_id, action, prompt_name, prompt_version, status, http_status, attempts, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(), a.id, payload.id, payload.action, payload.prompt.name, payload.prompt.version,
    error ? "error" : "success", httpStatus, attempts, error,
  ).run();
}

/** Hand a promise to `waitUntil` when the runtime has one, otherwise wait for it (tests, local servers). */
export async function runAfterResponse(executionCtx: () => { waitUntil?: (p: Promise<unknown>) => void }, p: Promise<unknown>) {
  let ctx: { waitUntil?: (p: Promise<unknown>) => void } | undefined;
  try { ctx = executionCtx(); } catch { ctx = undefined; }
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p.catch(() => undefined));
  else await p.catch(() => undefined);
}

/** Deliver one prompt event to every enabled automation that watches it. */
export async function dispatchPromptEvents(env: Env, projectId: string, events: { action: PromptAction; prompt: PromptRecord }[]): Promise<void> {
  if (events.length === 0) return;
  const { results } = await env.DB.prepare("SELECT * FROM prompt_automations WHERE enabled = 1 AND project_id = ?").bind(projectId).all<Row>();
  const automations = results.map(toAutomation);
  const jobs: Promise<void>[] = [];
  for (const ev of events) {
    const payload = promptPayload(ev.action, ev.prompt, crypto.randomUUID(), new Date().toISOString(), projectId);
    for (const a of automations) {
      if (!a.events.includes(ev.action)) continue;
      if (a.promptNames && !a.promptNames.includes(ev.prompt.name)) continue;
      jobs.push(deliver(env, a, payload));
    }
  }
  await Promise.all(jobs);
}

// --- API ------------------------------------------------------------------------

export const promptAutomationsApi = new Hono<AppEnv>();
promptAutomationsApi.use("/prompt-automations", requireProject);
promptAutomationsApi.use("/prompt-automations/*", requireProject);
promptAutomationsApi.onError((err, c) => {
  if (err instanceof EncryptionUnavailable) return c.json({ error: err.message }, 503);
  if (err instanceof ValidationError || err instanceof SyntaxError) return c.json({ error: err.message }, 400);
  throw err;
});

function checkEvents(v: unknown): PromptAction[] {
  if (!Array.isArray(v) || v.length === 0 || v.some((e) => !ACTIONS.includes(e))) {
    throw new ValidationError(`events must be a non-empty array of ${ACTIONS.join(" / ")}`);
  }
  return [...new Set(v as PromptAction[])];
}

function checkNames(v: unknown): string[] | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.some((n) => typeof n !== "string" || !n)) throw new ValidationError("promptNames must be an array of prompt names");
  return v.length ? [...new Set(v as string[])] : null;
}

function checkHeaders(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v) || Object.values(v).some((x) => typeof x !== "string")) {
    throw new ValidationError("headers must be an object of strings");
  }
  const reserved = ["authorization", "content-type", "x-langfuse-signature", "user-agent"];
  const bad = Object.keys(v).filter((k) => reserved.includes(k.toLowerCase()));
  if (bad.length) throw new ValidationError(`headers cannot set ${bad.join(", ")}`);
  return v as Record<string, string>;
}

function checkUrl(v: unknown): string {
  let u: URL;
  try { u = new URL(String(v)); } catch { throw new ValidationError("url must be an absolute URL"); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new ValidationError("url must use https (http only for localhost)");
  return u.toString();
}

const newWebhookSecret = () =>
  `whsec_${[...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

async function view(env: Env, r: Row) {
  const a = toAutomation(r);
  let preview: string | null = null;
  try { preview = maskSecret(await decryptSecret(env, a.secretEnc)); } catch { preview = null; }
  const last = await env.DB.prepare(
    "SELECT status, http_status, error, created_at FROM prompt_automation_executions WHERE automation_id = ? ORDER BY created_at DESC LIMIT 1",
  ).bind(a.id).first<Row>();
  return {
    id: a.id, name: a.name, events: a.events, promptNames: a.promptNames, enabled: a.enabled,
    action: a.actionType === "webhook"
      ? { type: "webhook", url: a.url, headers: a.headers, secretPreview: preview }
      : { type: "github-dispatch", url: a.url, eventType: a.eventType ?? DEFAULT_EVENT_TYPE, headers: a.headers, tokenPreview: preview },
    lastExecution: last ? { status: last.status, httpStatus: last.http_status ?? null, error: last.error ?? null, createdAt: last.created_at } : null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

promptAutomationsApi.get("/prompt-automations", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM prompt_automations WHERE project_id = ? ORDER BY created_at DESC").bind(projectOf(c)).all<Row>();
  return c.json({ automations: await Promise.all(results.map((r) => view(c.env, r))) });
});

promptAutomationsApi.post("/prompt-automations", async (c) => {
  const b = await c.req.json<Row>();
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : null;
  if (!name) throw new ValidationError("name is required");
  const events = checkEvents(b.events);
  const promptNames = checkNames(b.promptNames);
  const action = (b.action ?? {}) as Row;
  const headers = checkHeaders(action.headers);
  let url: string;
  let secret: string;
  let eventType: string | null = null;
  let actionType: Automation["actionType"];
  if (action.type === "webhook") {
    actionType = "webhook";
    url = checkUrl(action.url);
    secret = newWebhookSecret();
  } else if (action.type === "github-dispatch") {
    actionType = "github-dispatch";
    const repo = typeof action.repository === "string" ? action.repository.trim() : "";
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new ValidationError('action.repository must be "owner/repo"');
    if (typeof action.token !== "string" || !action.token.trim()) throw new ValidationError("action.token (a GitHub token with repo or contents:write access) is required");
    const apiBase = typeof action.apiBaseUrl === "string" && action.apiBaseUrl ? checkUrl(action.apiBaseUrl).replace(/\/$/, "") : "https://api.github.com";
    url = `${apiBase}/repos/${repo}/dispatches`;
    secret = action.token.trim();
    eventType = typeof action.eventType === "string" && action.eventType.trim() ? action.eventType.trim().slice(0, 100) : DEFAULT_EVENT_TYPE;
  } else {
    throw new ValidationError('action.type must be "webhook" or "github-dispatch"');
  }
  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    `INSERT INTO prompt_automations (id, name, events, prompt_names, action_type, url, headers, event_type, secret_enc, project_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, name, JSON.stringify(events), promptNames ? JSON.stringify(promptNames) : null, actionType, url,
    JSON.stringify(headers), eventType, await encryptSecret(c.env, secret), projectOf(c)).run();
  const row = await c.env.DB.prepare("SELECT * FROM prompt_automations WHERE id = ?").bind(id).first<Row>();
  // The webhook signing secret is shown once; a GitHub token is never returned.
  return c.json({ ...(await view(c.env, row!)), ...(actionType === "webhook" ? { secret } : {}) }, 201);
});

async function load(c: Context<AppEnv>, id: string): Promise<Row | null> {
  return c.env.DB.prepare("SELECT * FROM prompt_automations WHERE id = ? AND project_id = ?").bind(id, projectOf(c)).first<Row>();
}

promptAutomationsApi.patch("/prompt-automations/:id", async (c) => {
  const row = await load(c, c.req.param("id"));
  if (!row) return c.json({ error: "automation not found" }, 404);
  const b = await c.req.json<Row>();
  const sets: string[] = [];
  const params: unknown[] = [];
  if (b.name !== undefined) {
    if (typeof b.name !== "string" || !b.name.trim()) throw new ValidationError("name must be a non-empty string");
    sets.push("name = ?"); params.push(b.name.trim());
  }
  if (b.events !== undefined) { sets.push("events = ?"); params.push(JSON.stringify(checkEvents(b.events))); }
  if (b.promptNames !== undefined) { const n = checkNames(b.promptNames); sets.push("prompt_names = ?"); params.push(n ? JSON.stringify(n) : null); }
  if (b.headers !== undefined) { sets.push("headers = ?"); params.push(JSON.stringify(checkHeaders(b.headers))); }
  if (b.enabled !== undefined) { sets.push("enabled = ?"); params.push(b.enabled ? 1 : 0); }
  if (sets.length) {
    await c.env.DB.prepare(`UPDATE prompt_automations SET ${sets.join(", ")}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`)
      .bind(...params, row.id).run();
  }
  return c.json(await view(c.env, (await load(c, String(row.id)))!));
});

promptAutomationsApi.delete("/prompt-automations/:id", async (c) => {
  const row = await load(c, c.req.param("id"));
  if (!row) return c.body(null, 204);
  await c.env.DB.prepare("DELETE FROM prompt_automations WHERE id = ?").bind(row.id).run();
  await c.env.DB.prepare("DELETE FROM prompt_automation_executions WHERE automation_id = ?").bind(row.id).run();
  return c.body(null, 204);
});

promptAutomationsApi.post("/prompt-automations/:id/rotate-secret", async (c) => {
  const row = await load(c, c.req.param("id"));
  if (!row) return c.json({ error: "automation not found" }, 404);
  if (row.action_type !== "webhook") throw new ValidationError("only webhook automations have a signing secret; PATCH is not used for tokens, recreate the automation");
  const secret = newWebhookSecret();
  await c.env.DB.prepare("UPDATE prompt_automations SET secret_enc = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
    .bind(await encryptSecret(c.env, secret), row.id).run();
  return c.json({ secret });
});

promptAutomationsApi.post("/prompt-automations/:id/test", async (c) => {
  const row = await load(c, c.req.param("id"));
  if (!row) return c.json({ error: "automation not found" }, 404);
  const ts = new Date().toISOString();
  const sample: PromptRecord = {
    id: "test-prompt", name: "gatelane-test", version: 1, type: "text", prompt: "This is a test event from gatelane.",
    config: {}, labels: ["latest"], tags: [], commitMessage: "test", createdBy: null, createdAt: ts, updatedAt: ts, resolutionGraph: null,
  };
  await deliver(c.env, toAutomation(row), promptPayload("created", sample, crypto.randomUUID(), ts, projectOf(c)));
  const last = await c.env.DB.prepare(
    "SELECT status, http_status, error, attempts FROM prompt_automation_executions WHERE automation_id = ? ORDER BY created_at DESC LIMIT 1",
  ).bind(row.id).first<Row>();
  return c.json({ status: last?.status, httpStatus: last?.http_status ?? null, error: last?.error ?? null, attempts: last?.attempts });
});

promptAutomationsApi.get("/prompt-automations/:id/executions", async (c) => {
  const row = await load(c, c.req.param("id"));
  if (!row) return c.json({ error: "automation not found" }, 404);
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM prompt_automation_executions WHERE automation_id = ? ORDER BY created_at DESC LIMIT 100",
  ).bind(row.id).all<Row>();
  return c.json({
    executions: results.map((r) => ({
      id: r.id, eventId: r.event_id, action: r.action, promptName: r.prompt_name, promptVersion: r.prompt_version,
      status: r.status, httpStatus: r.http_status ?? null, attempts: r.attempts, error: r.error ?? null, createdAt: r.created_at,
    })),
  });
});
