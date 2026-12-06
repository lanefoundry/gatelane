/**
 * Projects and their API keys (admin token only).
 *
 *   GET    /v1/projects
 *   POST   /v1/projects                       { id?, name }
 *   PATCH  /v1/projects/:id                   { name }
 *   DELETE /v1/projects/:id                   only when it holds no traces, dashboards, alerts, prompts, datasets, evaluators or LLM connections
 *   GET    /v1/projects/:id/api-keys
 *   POST   /v1/projects/:id/api-keys          { note? } → { publicKey, secretKey } (the secret is shown once)
 *   DELETE /v1/projects/:id/api-keys/:keyId   revoke
 *
 * Plus, for any token: GET /v1/whoami → the caller's kind and project.
 */
import { Hono } from "hono";
import { DEFAULT_PROJECT, projectOf, requireAdmin, requireProject, sha256Hex, type AppEnv } from "./auth.js";

type Row = Record<string, unknown>;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const projectsApi = new Hono<AppEnv>();
projectsApi.use("/projects", requireAdmin);
projectsApi.use("/projects/*", requireAdmin);
projectsApi.use("/whoami", requireProject);

projectsApi.get("/whoami", (c) => c.json({ kind: c.get("authKind"), projectId: projectOf(c) }));

const toProject = (r: Row) => ({
  id: r.id, name: r.name, createdAt: r.created_at,
  traceCount: r.trace_count ?? 0, lastTraceAt: r.last_trace_at ?? null, keyCount: r.key_count ?? 0,
});

const toKey = (r: Row) => ({
  id: r.id, projectId: r.project_id, publicKey: r.public_key, secretHint: `…${String(r.secret_hint)}`,
  note: r.note ?? null, createdAt: r.created_at, lastUsedAt: r.last_used_at ?? null, revokedAt: r.revoked_at ?? null,
});

async function project(c: { env: AppEnv["Bindings"] }, id: string) {
  return c.env.DB.prepare("SELECT * FROM projects WHERE id = ?").bind(id).first<Row>();
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63) || crypto.randomUUID().slice(0, 8);
}

function randomToken(bytes = 24): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

projectsApi.get("/projects", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.*,
       (SELECT COUNT(*) FROM traces t WHERE t.project_id = p.id) AS trace_count,
       (SELECT MAX(timestamp) FROM traces t WHERE t.project_id = p.id) AS last_trace_at,
       (SELECT COUNT(*) FROM api_keys k WHERE k.project_id = p.id AND k.revoked_at IS NULL) AS key_count
     FROM projects p ORDER BY p.created_at ASC`,
  ).all<Row>();
  return c.json({ projects: results.map(toProject) });
});

projectsApi.post("/projects", async (c) => {
  const b = await c.req.json<Row>().catch(() => ({}) as Row);
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name) return c.json({ error: "name is required" }, 400);
  const id = typeof b.id === "string" && b.id ? b.id : slug(name);
  if (!ID_RE.test(id)) return c.json({ error: "id must be lowercase letters, digits and dashes (max 63)" }, 400);
  if (await project(c, id)) return c.json({ error: `project "${id}" already exists` }, 409);
  const dup = await c.env.DB.prepare("SELECT id FROM projects WHERE name = ?").bind(name).first();
  if (dup) return c.json({ error: `a project named "${name}" already exists` }, 409);
  await c.env.DB.prepare("INSERT INTO projects (id, name) VALUES (?, ?)").bind(id, name).run();
  return c.json(toProject((await project(c, id))!), 201);
});

projectsApi.patch("/projects/:id", async (c) => {
  const p = await project(c, c.req.param("id"));
  if (!p) return c.json({ error: "project not found" }, 404);
  const b = await c.req.json<Row>().catch(() => ({}) as Row);
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name) return c.json({ error: "name is required" }, 400);
  const dup = await c.env.DB.prepare("SELECT id FROM projects WHERE name = ? AND id != ?").bind(name, p.id).first();
  if (dup) return c.json({ error: `a project named "${name}" already exists` }, 409);
  await c.env.DB.prepare("UPDATE projects SET name = ? WHERE id = ?").bind(name, p.id).run();
  return c.json(toProject((await project(c, String(p.id)))!));
});

projectsApi.delete("/projects/:id", async (c) => {
  const id = c.req.param("id");
  if (id === DEFAULT_PROJECT) return c.json({ error: "the default project cannot be deleted" }, 400);
  if (!(await project(c, id))) return c.json({ error: "project not found" }, 404);
  for (const table of ["traces", "dashboards", "alert_rules", "prompts", "eval_datasets", "evaluators", "llm_connections"]) {
    const used = await c.env.DB.prepare(`SELECT 1 FROM ${table} WHERE project_id = ? LIMIT 1`).bind(id).first();
    if (used) return c.json({ error: `project still has ${table.replace("_", " ")}; delete them first` }, 409);
  }
  await c.env.DB.prepare("DELETE FROM api_keys WHERE project_id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(id).run();
  return c.body(null, 204);
});

projectsApi.get("/projects/:id/api-keys", async (c) => {
  if (!(await project(c, c.req.param("id")))) return c.json({ error: "project not found" }, 404);
  const { results } = await c.env.DB.prepare("SELECT * FROM api_keys WHERE project_id = ? ORDER BY created_at DESC")
    .bind(c.req.param("id")).all<Row>();
  return c.json({ apiKeys: results.map(toKey) });
});

projectsApi.post("/projects/:id/api-keys", async (c) => {
  const p = await project(c, c.req.param("id"));
  if (!p) return c.json({ error: "project not found" }, 404);
  const b = await c.req.json<Row>().catch(() => ({}) as Row);
  const id = crypto.randomUUID();
  const publicKey = `pk-gl-${randomToken(12)}`;
  const secretKey = `sk-gl-${randomToken(24)}`;
  await c.env.DB.prepare(
    "INSERT INTO api_keys (id, project_id, public_key, secret_hash, secret_hint, note) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(id, p.id, publicKey, await sha256Hex(secretKey), secretKey.slice(-4), typeof b.note === "string" ? b.note : null).run();
  const row = await c.env.DB.prepare("SELECT * FROM api_keys WHERE id = ?").bind(id).first<Row>();
  return c.json({ ...toKey(row!), secretKey }, 201);
});

projectsApi.delete("/projects/:id/api-keys/:keyId", async (c) => {
  const r = await c.env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND project_id = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), c.req.param("keyId"), c.req.param("id")).run();
  return r.meta.changes ? c.body(null, 204) : c.json({ error: "key not found or already revoked" }, 404);
});
