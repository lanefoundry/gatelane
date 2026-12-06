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
 *
 * Names inside folders ("team/support") must be URL-encoded in the path.
 */
import { Hono } from "hono";
import type { Env } from "./types.js";
import { requireToken } from "./tracing-api.js";
import { ValidationError } from "./tracing-store.js";
import {
  PromptNotFound, createPrompt, deletePrompt, getPrompt, listPrompts, listVersions, promptMetrics, updatePromptLabels,
  type CreatePromptInput,
} from "./prompts-store.js";

export const promptsApi = new Hono<{ Bindings: Env }>();
promptsApi.use("/prompts", requireToken);
promptsApi.use("/prompts/*", requireToken);

promptsApi.onError((err, c) => {
  if (err instanceof PromptNotFound) return c.json({ error: err.message }, 404);
  if (err instanceof ValidationError || err instanceof SyntaxError) return c.json({ error: err.message }, 400);
  if (String(err).includes("UNIQUE")) return c.json({ error: "concurrent update, retry" }, 409);
  throw err;
});

const intParam = (v: string | undefined, field: string): number | undefined => {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ValidationError(`${field} must be a positive integer`);
  return n;
};
const optional = (v: string | undefined) => (v === undefined || v === "" ? undefined : v);

promptsApi.get("/prompts", async (c) => {
  const q = c.req.query();
  return c.json(await listPrompts(c.env, {
    name: optional(q.name), label: optional(q.label), tag: optional(q.tag),
    page: intParam(q.page, "page"), limit: intParam(q.limit, "limit"),
  }));
});

promptsApi.post("/prompts", async (c) => {
  const b = await c.req.json<Record<string, unknown>>();
  const record = await createPrompt(c.env, {
    name: b.name as string,
    type: b.type as CreatePromptInput["type"],
    prompt: b.prompt,
    config: b.config ?? undefined,
    labels: b.labels as string[] | null | undefined,
    tags: b.tags as string[] | null | undefined,
    commitMessage: (b.commitMessage as string | null | undefined) ?? null,
    createdBy: (b.createdBy as string | undefined) ?? null,
  });
  return c.json(record, 200);
});

promptsApi.patch("/prompts/:name/versions/:version", async (c) => {
  const b = await c.req.json<Record<string, unknown>>();
  const version = intParam(c.req.param("version"), "version")!;
  return c.json(await updatePromptLabels(c.env, c.req.param("name"), version, b));
});

promptsApi.get("/prompts/:name/versions", async (c) => c.json({ versions: await listVersions(c.env, c.req.param("name")) }));
promptsApi.get("/prompts/:name/metrics", async (c) => c.json({ metrics: await promptMetrics(c.env, c.req.param("name")) }));

promptsApi.get("/prompts/:name", async (c) => {
  const q = c.req.query();
  const resolve = q.resolve === undefined ? undefined : q.resolve !== "false";
  return c.json(await getPrompt(c.env, c.req.param("name"), {
    version: intParam(q.version, "version"),
    label: optional(q.label),
    ...(resolve === undefined ? {} : { resolve }),
  }));
});

promptsApi.delete("/prompts/:name", async (c) => {
  const q = c.req.query();
  await deletePrompt(c.env, c.req.param("name"), { version: intParam(q.version, "version"), label: optional(q.label) });
  return c.body(null, 204);
});
