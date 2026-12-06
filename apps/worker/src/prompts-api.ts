/**
 * Prompt management API (P4). Mounted at `/v1` and at Langfuse's
 * `/api/public/v2`, so the official Langfuse SDKs' `get_prompt` /
 * `create_prompt` / `update_prompt` work against gatelane unchanged.
 *
 *   GET    /prompts                              list (name, label, tag, page, limit)
 *   POST   /prompts                              create a version
 *   GET    /prompts/:name                        ?label= | ?version= (default label "production"), ?resolve=false
 *   DELETE /prompts/:name                        ?label= | ?version= | all versions
 *   PATCH  /prompts/:name/versions/:version      { newLabels, removeLabels }
 *   GET    /prompts/:name/versions               every version with labels (gatelane)
 *   GET    /prompts/:name/metrics                per-version usage from linked observations (gatelane)
 *   GET    /prompt-protected-labels              (gatelane, /v1 only)
 *   POST   /prompt-protected-labels              { label } — admin token only
 *   DELETE /prompt-protected-labels/:label       admin token only
 *
 * Langfuse v3 list, mounted at `/api/public/v3`:
 *   GET    /prompts                              latest + production version per prompt, filters, cursor
 *
 * Protected labels can only be set, moved, removed or deleted with
 * GATELANE_ADMIN_TOKEN (403 otherwise). Creates, label changes and deletes
 * fire prompt automations (`prompt-automations.ts`).
 *
 * Names inside folders ("team/support") must be URL-encoded in the path.
 */
import { Hono } from "hono";
import type { Env } from "./types.js";
import { isAdminRequest } from "./tracing-api.js";
import { projectOf, requireProject, type AppEnv } from "./auth.js";
import type { Context } from "hono";
import { ValidationError } from "./tracing-store.js";
import {
  LabelProtected, PromptNotFound, assertLabelsChangeable, createPrompt, deletePrompt, getPrompt, labelsOfVersions,
  listPrompts, listPromptsV3, listProtectedLabels, listVersions, promptMetrics, protectLabel, unprotectLabel, updatePromptLabels,
  type CreatePromptInput, type PromptRecord,
} from "./prompts-store.js";
import { dispatchPromptEvents, runAfterResponse, type PromptAction } from "./prompt-automations.js";

export const promptsApi = new Hono<AppEnv>();
promptsApi.use("/prompts", requireProject);
promptsApi.use("/prompts/*", requireProject);
promptsApi.use("/prompt-protected-labels", requireProject);
promptsApi.use("/prompt-protected-labels/*", requireProject);

const onError = (err: Error, c: { json: (b: unknown, s: 400 | 403 | 404 | 409) => Response }) => {
  if (err instanceof PromptNotFound) return c.json({ error: err.message }, 404);
  if (err instanceof LabelProtected) return c.json({ error: err.message }, 403);
  if (err instanceof ValidationError || err instanceof SyntaxError) return c.json({ error: err.message }, 400);
  if (String(err).includes("UNIQUE")) return c.json({ error: "concurrent update, retry" }, 409);
  throw err;
};
promptsApi.onError(onError);

const admin = (c: { env: Env; req: { header: (n: string) => string | undefined } }) => isAdminRequest(c.env, c.req.header("Authorization"));

/** Every version of a prompt with its labels, or an empty list. */
async function versionsOf(env: Env, projectId: string, name: string): Promise<PromptRecord[]> {
  try { return await listVersions(env, projectId, name); } catch (e) { if (e instanceof PromptNotFound) return []; throw e; }
}

/** Versions other than `except` whose labels differ between two snapshots get an "updated" event. */
function labelChanges(before: PromptRecord[], after: PromptRecord[], except?: number) {
  const key = (r: PromptRecord) => [...r.labels].sort().join("\u0000");
  const prev = new Map(before.map((r) => [r.version, key(r)]));
  return after
    .filter((r) => r.version !== except && prev.has(r.version) && prev.get(r.version) !== key(r))
    .map((r) => ({ action: "updated" as PromptAction, prompt: r }));
}

const fire = (c: Context<AppEnv>, events: { action: PromptAction; prompt: PromptRecord }[]) =>
  events.length
    ? runAfterResponse(() => c.executionCtx as { waitUntil?: (p: Promise<unknown>) => void }, dispatchPromptEvents(c.env, projectOf(c), events))
    : undefined;

const intParam = (v: string | undefined, field: string): number | undefined => {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ValidationError(`${field} must be a positive integer`);
  return n;
};
const optional = (v: string | undefined) => (v === undefined || v === "" ? undefined : v);

promptsApi.get("/prompts", async (c) => {
  const q = c.req.query();
  return c.json(await listPrompts(c.env, projectOf(c), {
    name: optional(q.name), label: optional(q.label), tag: optional(q.tag),
    page: intParam(q.page, "page"), limit: intParam(q.limit, "limit"),
  }));
});

promptsApi.post("/prompts", async (c) => {
  const b = await c.req.json<Record<string, unknown>>();
  if (Array.isArray(b.labels)) await assertLabelsChangeable(c.env, projectOf(c), b.labels as string[], admin(c));
  const before = typeof b.name === "string" ? await versionsOf(c.env, projectOf(c), b.name.trim()) : [];
  const record = await createPrompt(c.env, projectOf(c), {
    name: b.name as string,
    type: b.type as CreatePromptInput["type"],
    prompt: b.prompt,
    config: b.config ?? undefined,
    labels: b.labels as string[] | null | undefined,
    tags: b.tags as string[] | null | undefined,
    commitMessage: (b.commitMessage as string | null | undefined) ?? null,
    createdBy: (b.createdBy as string | undefined) ?? null,
  });
  await fire(c, [{ action: "created", prompt: record }, ...labelChanges(before, await versionsOf(c.env, projectOf(c), record.name), record.version)]);
  return c.json(record, 200);
});

promptsApi.patch("/prompts/:name/versions/:version", async (c) => {
  const b = await c.req.json<Record<string, unknown>>();
  const version = intParam(c.req.param("version"), "version")!;
  const name = c.req.param("name");
  const touched = [b.newLabels, b.removeLabels].flatMap((l) => (Array.isArray(l) ? (l as string[]) : []));
  await assertLabelsChangeable(c.env, projectOf(c), touched, admin(c));
  const before = await versionsOf(c.env, projectOf(c), name);
  const record = await updatePromptLabels(c.env, projectOf(c), name, version, b);
  const changed = labelChanges(before, await versionsOf(c.env, projectOf(c), name), version);
  await fire(c, [{ action: "updated", prompt: record }, ...changed]);
  return c.json(record);
});

promptsApi.get("/prompts/:name/versions", async (c) => c.json({ versions: await listVersions(c.env, projectOf(c), c.req.param("name")) }));
promptsApi.get("/prompts/:name/metrics", async (c) => c.json({ metrics: await promptMetrics(c.env, projectOf(c), c.req.param("name")) }));

promptsApi.get("/prompts/:name", async (c) => {
  const q = c.req.query();
  const resolve = q.resolve === undefined ? undefined : q.resolve !== "false";
  return c.json(await getPrompt(c.env, projectOf(c), c.req.param("name"), {
    version: intParam(q.version, "version"),
    label: optional(q.label),
    ...(resolve === undefined ? {} : { resolve }),
  }));
});

promptsApi.delete("/prompts/:name", async (c) => {
  const q = c.req.query();
  const name = c.req.param("name");
  const opts = { version: intParam(q.version, "version"), label: optional(q.label) };
  await assertLabelsChangeable(c.env, projectOf(c), await labelsOfVersions(c.env, projectOf(c), name, opts), admin(c));
  const before = await versionsOf(c.env, projectOf(c), name);
  await deletePrompt(c.env, projectOf(c), name, opts);
  const after = await versionsOf(c.env, projectOf(c), name);
  const left = new Set(after.map((r) => r.version));
  await fire(c, [
    ...before.filter((r) => !left.has(r.version)).map((r) => ({ action: "deleted" as PromptAction, prompt: r })),
    ...labelChanges(before, after),
  ]);
  return c.body(null, 204);
});

// --- protected labels (gatelane) --------------------------------------------------

promptsApi.get("/prompt-protected-labels", async (c) => c.json({ labels: await listProtectedLabels(c.env, projectOf(c)), admin: admin(c) }));

promptsApi.post("/prompt-protected-labels", async (c) => {
  if (!admin(c)) return c.json({ error: "only the admin token (GATELANE_ADMIN_TOKEN) may change protected labels" }, 403);
  const b = await c.req.json<Record<string, unknown>>();
  await protectLabel(c.env, projectOf(c), String(b.label ?? ""));
  return c.json({ labels: await listProtectedLabels(c.env, projectOf(c)) }, 201);
});

promptsApi.delete("/prompt-protected-labels/:label", async (c) => {
  if (!admin(c)) return c.json({ error: "only the admin token (GATELANE_ADMIN_TOKEN) may change protected labels" }, 403);
  await unprotectLabel(c.env, projectOf(c), c.req.param("label"));
  return c.body(null, 204);
});

// --- Langfuse v3 list ----------------------------------------------------------------

export const promptsV3Api = new Hono<AppEnv>();
promptsV3Api.use("/prompts", requireProject);
promptsV3Api.onError(onError);
promptsV3Api.get("/prompts", async (c) => {
  const q = c.req.query();
  return c.json(await listPromptsV3(c.env, projectOf(c), {
    name: optional(q.name), label: optional(q.label), tag: optional(q.tag), version: intParam(q.version, "version"),
    fromUpdatedAt: optional(q.fromUpdatedAt), toUpdatedAt: optional(q.toUpdatedAt), filter: optional(q.filter),
    cursor: optional(q.cursor), limit: intParam(q.limit, "limit"),
  }));
});
