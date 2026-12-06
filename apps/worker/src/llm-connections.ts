/**
 * LLM connections (P5), Langfuse-compatible. Mounted at `/v1` and `/api/public`.
 *
 *   GET    /llm-connections            ?page&limit — secrets excluded
 *   PUT    /llm-connections            upsert on `provider` { provider, adapter, secretKey, baseURL?, customModels?, withDefaultModels?, extraHeaders?, config? }
 *   DELETE /llm-connections/:id
 *   GET    /llm-connections/:id/models default (built-in price table) + custom models (gatelane)
 *
 * Adapters: openai (any OpenAI-compatible base URL), anthropic, google-ai-studio.
 */
import { Hono } from "hono";
import { PROVIDER_PRICING } from "@lanefoundry/gatelane-engine/llm";
import type { Env } from "./types.js";
import { projectOf, requireProject, type AppEnv } from "./auth.js";
import { ValidationError } from "./tracing-store.js";
import { EncryptionUnavailable, decryptSecret, encryptSecret } from "./secrets.js";
import { ADAPTERS, type Adapter, type Connection } from "./llm-chat.js";

type Row = Record<string, unknown>;

const parse = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== "string") return fallback;
  try { return JSON.parse(v) as T; } catch { return fallback; }
};

const DEFAULT_MODELS: Record<Adapter, string[]> = {
  openai: Object.keys(PROVIDER_PRICING.openai ?? {}),
  anthropic: Object.keys(PROVIDER_PRICING.anthropic ?? {}),
  "google-ai-studio": Object.keys(PROVIDER_PRICING.google ?? {}),
};

export function toLlmConnection(r: Row) {
  return {
    id: String(r.id),
    provider: String(r.provider),
    adapter: String(r.adapter),
    displaySecretKey: String(r.display_secret),
    baseURL: (r.base_url as string | null) ?? null,
    customModels: parse<string[]>(r.custom_models, []),
    withDefaultModels: Number(r.with_default_models) === 1,
    extraHeaderKeys: parse<string[]>(r.extra_header_keys, []),
    config: parse<Record<string, unknown> | null>(r.config, null),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function modelsFor(r: Row): string[] {
  const custom = parse<string[]>(r.custom_models, []);
  const defaults = Number(r.with_default_models) === 1 ? DEFAULT_MODELS[r.adapter as Adapter] ?? [] : [];
  return [...new Set([...custom, ...defaults])];
}

export async function loadConnection(env: Env, projectId: string, idOrProvider: string): Promise<{ row: Row; conn: Connection } | null> {
  const row = await env.DB.prepare("SELECT * FROM llm_connections WHERE project_id = ? AND (id = ? OR provider = ?)")
    .bind(projectId, idOrProvider, idOrProvider).first<Row>();
  if (!row) return null;
  const extraHeaders = row.extra_headers_enc ? parse<Record<string, string>>(await decryptSecret(env, String(row.extra_headers_enc)), {}) : {};
  return {
    row,
    conn: { adapter: row.adapter as Adapter, apiKey: await decryptSecret(env, String(row.secret_enc)), baseURL: (row.base_url as string | null) ?? null, extraHeaders },
  };
}

export async function listConnections(env: Env, projectId: string): Promise<Row[]> {
  return (await env.DB.prepare("SELECT * FROM llm_connections WHERE project_id = ? ORDER BY provider").bind(projectId).all<Row>()).results;
}

export const llmConnectionsApi = new Hono<AppEnv>();
llmConnectionsApi.use("/llm-connections", requireProject);
llmConnectionsApi.use("/llm-connections/*", requireProject);
llmConnectionsApi.onError((err, c) => {
  if (err instanceof EncryptionUnavailable) return c.json({ error: err.message }, 503);
  if (err instanceof ValidationError || err instanceof SyntaxError) return c.json({ error: err.message }, 400);
  throw err;
});

llmConnectionsApi.get("/llm-connections", async (c) => {
  const page = Math.max(1, Number(c.req.query("page") ?? 1) || 1);
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
  const all = await listConnections(c.env, projectOf(c));
  const data = all.slice((page - 1) * limit, page * limit).map(toLlmConnection);
  return c.json({ data, meta: { page, limit, totalItems: all.length, totalPages: Math.ceil(all.length / limit) } });
});

llmConnectionsApi.put("/llm-connections", async (c) => {
  const b = await c.req.json<Row>();
  const provider = typeof b.provider === "string" ? b.provider.trim() : "";
  if (!provider || provider.length > 100) throw new ValidationError("provider is required (a name for this connection, at most 100 characters)");
  if (!ADAPTERS.includes(b.adapter as Adapter)) throw new ValidationError(`adapter must be one of ${ADAPTERS.join(", ")}`);
  if (typeof b.secretKey !== "string" || !b.secretKey.trim()) throw new ValidationError("secretKey is required");
  let baseURL: string | null = null;
  if (b.baseURL !== undefined && b.baseURL !== null && b.baseURL !== "") {
    try { baseURL = new URL(String(b.baseURL)).toString().replace(/\/+$/, ""); } catch { throw new ValidationError("baseURL must be an absolute URL"); }
  }
  const customModels = b.customModels ?? [];
  if (!Array.isArray(customModels) || customModels.some((m) => typeof m !== "string" || !m.trim())) throw new ValidationError("customModels must be an array of model names");
  const extraHeaders = b.extraHeaders ?? {};
  if (typeof extraHeaders !== "object" || Array.isArray(extraHeaders) || Object.values(extraHeaders).some((v) => typeof v !== "string")) {
    throw new ValidationError("extraHeaders must be an object of strings");
  }
  const secret = b.secretKey.trim();
  const display = `...${secret.slice(-4)}`;
  const headerKeys = Object.keys(extraHeaders);
  const params = [
    b.adapter, await encryptSecret(c.env, secret), display, baseURL, JSON.stringify(customModels.map((m: string) => m.trim())),
    b.withDefaultModels === false ? 0 : 1, headerKeys.length ? await encryptSecret(c.env, JSON.stringify(extraHeaders)) : null,
    JSON.stringify(headerKeys), b.config === undefined || b.config === null ? null : JSON.stringify(b.config),
  ];
  await c.env.DB.prepare(
    `INSERT INTO llm_connections (id, project_id, provider, adapter, secret_enc, display_secret, base_url, custom_models, with_default_models, extra_headers_enc, extra_header_keys, config)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id, provider) DO UPDATE SET adapter = excluded.adapter, secret_enc = excluded.secret_enc, display_secret = excluded.display_secret,
       base_url = excluded.base_url, custom_models = excluded.custom_models, with_default_models = excluded.with_default_models,
       extra_headers_enc = excluded.extra_headers_enc, extra_header_keys = excluded.extra_header_keys, config = excluded.config,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  ).bind(crypto.randomUUID(), projectOf(c), provider, ...params).run();
  const row = await c.env.DB.prepare("SELECT * FROM llm_connections WHERE project_id = ? AND provider = ?").bind(projectOf(c), provider).first<Row>();
  return c.json(toLlmConnection(row!));
});

llmConnectionsApi.delete("/llm-connections/:id", async (c) => {
  const r = await c.env.DB.prepare("DELETE FROM llm_connections WHERE id = ? AND project_id = ?").bind(c.req.param("id"), projectOf(c)).run();
  if (!Number(r.meta?.changes ?? 0)) return c.json({ error: "LLM connection not found" }, 404);
  return c.json({ message: "LLM connection deleted" });
});

llmConnectionsApi.get("/llm-connections/:id/models", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM llm_connections WHERE project_id = ? AND (id = ? OR provider = ?)")
    .bind(projectOf(c), c.req.param("id"), c.req.param("id")).first<Row>();
  if (!row) return c.json({ error: "LLM connection not found" }, 404);
  return c.json({ models: modelsFor(row) });
});
