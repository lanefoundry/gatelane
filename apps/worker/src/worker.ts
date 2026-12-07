import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./types.js";
import { captureEndpoint } from "./capture-endpoint.js";
import { replayApi } from "./replay-api.js";
import { canaryApi } from "./canary-api.js";
import { canarySplitApi } from "./canary-split.js";
import { langfuseCompatApi, tracingApi } from "./tracing-api.js";
import { evalApi } from "./eval-api.js";
import { langfuseDatasetsApi } from "./dataset-runs.js";
import { promptsApi, promptsV3Api } from "./prompts-api.js";
import { promptAutomationsApi } from "./prompt-automations.js";
import { llmConnectionsApi } from "./llm-connections.js";
import { metricsV2Api } from "./metrics-v2.js";
import { dashboardsApi } from "./dashboards-api.js";
import { alertsApi, evaluateAlerts } from "./alerts.js";
import { playgroundApi } from "./playground-api.js";
import { projectsApi } from "./projects-api.js";
import { oobApi } from "./oob-api.js";
import { mcpFixtureApi } from "./mcp-fixture-api.js";
import { runOnlineEvaluators } from "./online-eval.js";
import { scheduled } from "./scheduled.js";

const app = new Hono<{ Bindings: Env }>();

app.use("*", cors());

app.get("/", (c) => c.json({ name: "gatelane", version: "0.0.0-dev", status: "ok" }));
app.get("/health", (c) => c.json({ status: "ok" }));

app.route("/v1", captureEndpoint);
app.route("/v1", replayApi);
app.route("/v1", canarySplitApi);
app.route("/v1", canaryApi);
app.route("/v1", tracingApi);
app.route("/v1", evalApi);
app.route("/v1", promptsApi);
app.route("/v1", promptAutomationsApi);
app.route("/v1", llmConnectionsApi);
app.route("/v1", metricsV2Api);
app.route("/v1", dashboardsApi);
app.route("/v1", alertsApi);
app.route("/v1", playgroundApi);
app.route("/v1", projectsApi);
app.route("/v1", oobApi);
app.route("/v1", mcpFixtureApi);
app.route("/api/public", llmConnectionsApi);
app.route("/api/public", langfuseCompatApi);
app.route("/api/public", langfuseDatasetsApi);
app.route("/api/public/v2", promptsApi);
app.route("/api/public/v2", metricsV2Api);
app.route("/api/public/v3", promptsV3Api);

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext) {
    await scheduled(env);
    // Online evaluators: a failure here must not block the canary tick above.
    try {
      await runOnlineEvaluators(env);
    } catch (err) {
      console.error("online evaluators failed", err);
    }
    try {
      await evaluateAlerts(env);
    } catch (err) {
      console.error("alerts failed", err);
    }
  },
};
