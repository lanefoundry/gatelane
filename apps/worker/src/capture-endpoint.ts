import { Hono } from "hono";
import type { Env, CaptureInput } from "./types.js";
import { capture, writeAuditLog } from "./db.js";
import { isInstanceToken } from "./auth.js";

export const captureEndpoint = new Hono<{ Bindings: Env }>();

captureEndpoint.post("/capture", async (c) => {
  const token = c.req.header("Authorization")?.replace("Bearer ", "");
  if (!isInstanceToken(c.env, token)) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const body = await c.req.json<CaptureInput & { response: unknown }>();

  const { record } = await capture(c.env, body, async () => body.response);

  await writeAuditLog(c.env, {
    action: "capture",
    resourceType: "capture",
    resourceId: record.id,
    actor: "api",
    detail: { model: record.model, provider: record.provider },
  });

  return c.json({ id: record.id, traceId: record.traceId }, 201);
});
