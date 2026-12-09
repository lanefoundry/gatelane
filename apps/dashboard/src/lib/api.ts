const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:8787";

const TOKEN_KEY = "gatelane.token";

/** API token: set in the sidebar (localStorage) or at build time via VITE_API_TOKEN. */
export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? import.meta.env.VITE_API_TOKEN ?? "";
}

export function setToken(token: string): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

const PROJECT_KEY = "gatelane.project";
const ENV_KEY = "gatelane.environment";

/** Selected project (sent as X-Gatelane-Project); empty means the token's own / default project. */
export function getProject(): string {
  return localStorage.getItem(PROJECT_KEY) ?? "";
}
export function setProject(id: string): void {
  if (id) localStorage.setItem(PROJECT_KEY, id);
  else localStorage.removeItem(PROJECT_KEY);
}
/** Selected environment filter for traces, sessions, users and metrics; empty means all. */
export function getEnvironment(): string {
  return localStorage.getItem(ENV_KEY) ?? "";
}
export function setEnvironment(env: string): void {
  if (env) localStorage.setItem(ENV_KEY, env);
  else localStorage.removeItem(ENV_KEY);
}
const withEnv = <T extends object>(f: T): T & { environment?: string } => ({ environment: getEnvironment() || undefined, ...f });

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = getToken();
  const project = getProject();
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(project ? { "X-Gatelane-Project": project } : {}),
    ...extra,
  };
}

/** A non-2xx API response; `status` lets pages tell "not found" from other failures. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

async function fetchJson<T>(path: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, { headers: authHeaders() });
  if (!res.ok) throw new ApiError(res.status, `API error: ${res.status} ${res.statusText}`.trim());
  return res.json() as Promise<T>;
}

export function getCaptures(params?: { since?: string; model?: string; limit?: number }) {
  const qs = new URLSearchParams();
  if (params?.since) qs.set("since", params.since);
  if (params?.model) qs.set("model", params.model);
  if (params?.limit) qs.set("limit", String(params.limit));
  const query = qs.toString();
  return fetchJson<{ captures: Record<string, unknown>[] }>(`/v1/captures${query ? `?${query}` : ""}`);
}

export function getDatasets() {
  return fetchJson<{ datasets: unknown[] }>("/v1/datasets");
}

export function getDataset(id: string) {
  return fetchJson<unknown>(`/v1/datasets/${id}`);
}

export function getReplayRuns() {
  return fetchJson<{ runs: unknown[] }>("/v1/replay-runs");
}

export function getReplayRun(id: string) {
  return fetchJson<unknown>(`/v1/replay-runs/${id}`);
}

export function getPromotions() {
  return fetchJson<{ promotions: unknown[] }>("/v1/promotions");
}

export function getPromotion(id: string) {
  return fetchJson<unknown>(`/v1/promotions/${id}`);
}

export function getAuditLog() {
  return fetchJson<{ entries: unknown[] }>("/v1/audit-log");
}

export function getCanaries() {
  return fetchJson<{ canaries: Record<string, unknown>[] }>("/v1/canaries");
}

export function getCanary(id: string) {
  return fetchJson<Record<string, unknown>>(`/v1/canaries/${id}`);
}

export async function advanceCanary(id: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_BASE}/v1/canaries/${id}/advance`, { method: "POST", headers: authHeaders() });
  if (!res.ok) throw new Error(`API error: ${res.status} ${res.statusText}`);
  return res.json() as Promise<Record<string, unknown>>;
}

export async function rollbackCanaryApi(id: string, reason: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_BASE}/v1/canaries/${id}/rollback`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ reason }),
  });
  if (!res.ok) throw new Error(`API error: ${res.status} ${res.statusText}`);
  return res.json() as Promise<Record<string, unknown>>;
}

// --- tracing ----------------------------------------------------------------

export interface Usage { input: number | null; output: number | null; total?: number | null }

export interface Score {
  id: string;
  traceId: string | null;
  observationId: string | null;
  sessionId: string | null;
  name: string;
  value: number | string | null;
  stringValue?: string | null;
  dataType: "NUMERIC" | "CATEGORICAL" | "BOOLEAN" | "TEXT" | "CORRECTION";
  source: "API" | "EVAL" | "ANNOTATION";
  comment: string | null;
  author: string | null;
  timestamp: string;
}

export interface Observation {
  id: string;
  traceId: string;
  parentObservationId: string | null;
  type: string;
  name: string | null;
  startTime: string;
  endTime: string | null;
  latencyMs: number | null;
  model: string | null;
  modelParameters: unknown;
  input: unknown;
  output: unknown;
  metadata: Record<string, unknown>;
  level: "DEBUG" | "DEFAULT" | "WARNING" | "ERROR";
  statusMessage: string | null;
  usage: Usage;
  /** Langfuse-style buckets, e.g. { input, input_cache_read, output, output_reasoning, total }. */
  usageDetails: Record<string, number> | null;
  costDetails: Record<string, number> | null;
  costUsd: number | null;
  promptName: string | null;
  promptVersion: number | null;
}

export type ObservationNode = Observation & { children: ObservationNode[] };

/** Fields shared by trace list rows and trace detail. */
export interface TraceBase {
  id: string;
  name: string | null;
  userId: string | null;
  sessionId: string | null;
  tags: string[];
  environment: string;
  timestamp: string;
  input: unknown;
  output: unknown;
}

export interface TraceSummary extends TraceBase {
  observationCount: number;
  errorCount: number;
  usage: Usage;
  costUsd: number | null;
  latencyMs: number | null;
  [key: string]: unknown;
}

export interface TraceDetail extends TraceBase {
  metadata: Record<string, unknown>;
  release: string | null;
  version: string | null;
  observations: Observation[];
  tree: ObservationNode[];
  scores: Score[];
}

export interface SessionSummary {
  id: string;
  traceCount: number;
  firstAt: string;
  lastAt: string;
  userIds: string[];
  [key: string]: unknown;
}

export interface MetricsRow {
  date: string;
  model: string;
  count: number;
  errorCount: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  latencyMs: { avg: number | null; p50: number | null; p95: number | null };
}

function qs(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

export function getTraces(f: { userId?: string; sessionId?: string; name?: string; tag?: string; since?: string; search?: string; fullText?: boolean; limit?: number; offset?: number }) {
  const { tag, fullText, ...rest } = f;
  return fetchJson<{ traces: TraceSummary[] }>(`/v1/traces${qs({ ...withEnv(rest), tags: tag, searchType: fullText ? "content" : undefined })}`);
}

export interface UserSummary {
  id: string;
  traceCount: number;
  sessionCount: number;
  observationCount: number;
  errorCount: number;
  firstAt: string;
  lastAt: string;
  usage: Usage;
  costUsd: number | null;
  [key: string]: unknown;
}

export function getUsers(f: { search?: string; limit?: number; offset?: number } = {}) {
  return fetchJson<{ users: UserSummary[] }>(`/v1/users${qs(withEnv(f))}`);
}

export function getUser(id: string) {
  return fetchJson<UserSummary>(`/v1/users/${encodeURIComponent(id)}`);
}

export function getTrace(id: string) {
  return fetchJson<TraceDetail>(`/v1/traces/${encodeURIComponent(id)}`);
}

export function getSessions(f: { userId?: string; limit?: number; offset?: number } = {}) {
  return fetchJson<{ sessions: SessionSummary[] }>(`/v1/sessions${qs(withEnv(f))}`);
}

export function getSession(id: string) {
  return fetchJson<{ id: string; traces: TraceDetail[]; scores: Score[] }>(`/v1/sessions/${encodeURIComponent(id)}`);
}

export function getScores(f: { traceId?: string; name?: string; source?: string; limit?: number } = {}) {
  return fetchJson<{ scores: Score[] }>(`/v1/scores${qs(f)}`);
}

export async function createScore(body: {
  traceId?: string;
  observationId?: string;
  sessionId?: string;
  name: string;
  value: number | string | boolean;
  dataType?: Score["dataType"];
  source?: Score["source"];
  comment?: string;
}): Promise<{ id: string }> {
  const res = await fetch(`${API_BASE}/v1/scores`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { id?: string; error?: string };
  if (!res.ok) throw new Error(json.error ?? `API error: ${res.status}`);
  return json as { id: string };
}

export function getDailyMetrics(f: { since?: string; until?: string } = {}) {
  return fetchJson<{ rows: MetricsRow[] }>(`/v1/metrics/daily${qs(withEnv(f))}`);
}

// --- evaluation loop (P3) ------------------------------------------------------

async function sendJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = (text ? JSON.parse(text) : null) as T & { error?: string };
  if (!res.ok) throw new Error(json?.error ?? `API error: ${res.status}`);
  return json;
}

export interface EvalDataset { id: string; name: string; description: string; itemCount: number; updatedAt: string; [k: string]: unknown }
export interface EvalDatasetItem {
  id: string; input: unknown; expectedOutput: unknown; metadata: Record<string, unknown>;
  sourceTraceId: string | null; sourceObservationId: string | null; status: "ACTIVE" | "ARCHIVED"; createdAt: string;
  [k: string]: unknown;
}

export const getEvalDatasets = () => fetchJson<{ datasets: EvalDataset[] }>("/v1/eval-datasets");
export const getEvalDataset = (name: string) =>
  fetchJson<{ id: string; name: string; description: string; items: EvalDatasetItem[] }>(`/v1/eval-datasets/${encodeURIComponent(name)}`);
export const createEvalDataset = (body: { name: string; description?: string }) => sendJson<{ id: string }>("POST", "/v1/eval-datasets", body);
export const addEvalDatasetItem = (name: string, body: { input?: unknown; expectedOutput?: unknown; sourceTraceId?: string; sourceObservationId?: string }) =>
  sendJson<{ id: string }>("POST", `/v1/eval-datasets/${encodeURIComponent(name)}/items`, body);
export const setEvalDatasetItemStatus = (name: string, id: string, status: "ACTIVE" | "ARCHIVED") =>
  sendJson<{ id: string }>("PATCH", `/v1/eval-datasets/${encodeURIComponent(name)}/items/${encodeURIComponent(id)}`, { status });
export interface DatasetRunStats {
  id: string; name: string; description: string | null; createdAt: string;
  itemCount: number; avgLatencyMs: number | null; totalCostUsd: number | null;
  scores: Record<string, { avg: number; count: number }>;
  [k: string]: unknown;
}
export interface DatasetRunCell {
  traceId: string; observationId: string | null; traceFound: boolean; output: unknown;
  latencyMs: number | null; costUsd: number | null; scores: Record<string, unknown>;
}
export interface DatasetRunComparison {
  runs: DatasetRunStats[];
  items: Array<{ id: string; input: unknown; expectedOutput: unknown; status: string; runs: Record<string, DatasetRunCell | null> }>;
}
export interface DatasetRunsPage { page: number; limit: number; totalItems: number; totalPages: number }
export const getEvalDatasetRuns = (name: string, page = 1) =>
  fetchJson<{ runs: DatasetRunStats[]; meta?: DatasetRunsPage }>(`/v1/eval-datasets/${encodeURIComponent(name)}/runs?page=${page}`);
export const compareEvalDatasetRuns = (name: string, runs: string[]) =>
  fetchJson<DatasetRunComparison>(`/v1/eval-datasets/${encodeURIComponent(name)}/runs/compare?runs=${runs.map(encodeURIComponent).join(",")}`);
export const deleteEvalDatasetRun = (name: string, run: string) =>
  sendJson<null>("DELETE", `/v1/eval-datasets/${encodeURIComponent(name)}/runs/${encodeURIComponent(run)}`);
export const freezeEvalDataset = (name: string) =>
  sendJson<{ id: string; contentHash: string; itemCount: number; reused: boolean }>("POST", `/v1/eval-datasets/${encodeURIComponent(name)}/freeze`);

export interface ScoreConfig {
  id: string; name: string; dataType: Score["dataType"]; minValue: number | null; maxValue: number | null;
  categories: string[] | null; description: string; archived: boolean; [k: string]: unknown;
}
export const getScoreConfigs = () => fetchJson<{ configs: ScoreConfig[] }>("/v1/score-configs");
export const createScoreConfig = (body: { name: string; dataType: Score["dataType"]; minValue?: number; maxValue?: number; categories?: string[]; description?: string }) =>
  sendJson<{ id: string }>("POST", "/v1/score-configs", body);

export interface AnnotationQueue { id: string; name: string; description: string; pending: number; completed: number; [k: string]: unknown }
export interface QueueItem { id: string; objectType: "TRACE" | "OBSERVATION" | "SESSION"; objectId: string; traceId: string | null; status: string; assignedTo: string | null }
export const getQueues = () => fetchJson<{ queues: AnnotationQueue[] }>("/v1/annotation-queues");
export const getQueue = (id: string) =>
  fetchJson<{ id: string; name: string; description: string; scoreConfigs: ScoreConfig[] }>(`/v1/annotation-queues/${encodeURIComponent(id)}`);
export const createQueue = (body: { name: string; description?: string; scoreConfigIds: string[] }) =>
  sendJson<{ id: string }>("POST", "/v1/annotation-queues", body);
export const getAttackVector = (traceId: string) =>
  fetchJson<{ vector: { name: string; payload: string; source: string }; yaml: string }>(`/v1/traces/${encodeURIComponent(traceId)}/attack-vector`);
export const enqueue = (id: string, items: Array<{ objectType: QueueItem["objectType"]; objectId: string }>) =>
  sendJson<{ added: number }>("POST", `/v1/annotation-queues/${encodeURIComponent(id)}/items`, { items });
export const claimNext = (id: string, user: string) =>
  sendJson<{ item: QueueItem | null }>("POST", `/v1/annotation-queues/${encodeURIComponent(id)}/next`, { user });
export const completeItem = (queueId: string, itemId: string, body: { author: string; scores: Array<{ configId: string; value: number | string | boolean; comment?: string }> }) =>
  sendJson<{ scoreIds: string[] }>("POST", `/v1/annotation-queues/${encodeURIComponent(queueId)}/items/${encodeURIComponent(itemId)}/complete`, body);

export interface Evaluator {
  id: string; name: string; enabled: boolean; target: "trace" | "observation";
  filter: { name?: string; tags?: string[]; environment?: string; observationType?: string; observationName?: string; model?: string };
  samplingRate: number; delaySeconds: number; prompt: string; scoreName: string; scoreDataType: JudgeScoreType;
  judgeModel: string | null; maxPerRun: number; completed: number; errors: number;
  /** How the model replies: LLM judge JSON, Llama Guard verdict, or a text classifier's labels. */
  replyFormat?: ReplyFormat; [k: string]: unknown;
}
export type ReplyFormat = "json" | "llama-guard" | "hf-classifier";
/** Score types an LLM judge can produce. */
export type JudgeScoreType = "NUMERIC" | "BOOLEAN" | "CATEGORICAL";
export const OBSERVATION_TYPES = ["generation", "span", "event", "tool", "agent", "retriever", "guardrail", "chain", "embedding", "evaluator"];
export interface EvaluatorJob { traceId: string; observationId: string | null; status: string; scoreId: string | null; error: string | null; createdAt: string; [k: string]: unknown }
export const getEvaluators = () => fetchJson<{ evaluators: Evaluator[] }>("/v1/evaluators");
export const createEvaluator = (body: Partial<Evaluator>) => sendJson<{ id: string }>("POST", "/v1/evaluators", body);
export const updateEvaluator = (id: string, body: Partial<Evaluator>) => sendJson<{ id: string }>("PATCH", `/v1/evaluators/${encodeURIComponent(id)}`, body);
export const runEvaluatorNow = (id: string, since?: string) =>
  sendJson<{ scored: number; skipped: number; failed: number }>("POST", `/v1/evaluators/${encodeURIComponent(id)}/run`, since ? { since } : {});
export const getEvaluatorJobs = (id: string) => fetchJson<{ jobs: EvaluatorJob[] }>(`/v1/evaluators/${encodeURIComponent(id)}/jobs`);

export interface ModelPrice { id: string; modelPattern: string; shared?: boolean; inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion: number | null; cacheWritePerMillion: number | null; startDate: string | null; [k: string]: unknown }
export const getModelPrices = () => fetchJson<{ prices: ModelPrice[] }>("/v1/model-prices");
export const createModelPrice = (body: { modelPattern: string; inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion?: number; cacheWritePerMillion?: number; startDate?: string }) =>
  sendJson<{ id: string }>("POST", "/v1/model-prices", body);
export const deleteModelPrice = (id: string) => sendJson<null>("DELETE", `/v1/model-prices/${encodeURIComponent(id)}`);

// --- prompts (P4) -------------------------------------------------------------

export type PromptChatMessage = { role: string; content: string } | { type: "placeholder"; name: string };
export interface PromptVersion {
  id: string; name: string; version: number; type: "text" | "chat"; prompt: string | PromptChatMessage[];
  config: unknown; labels: string[]; tags: string[]; commitMessage: string | null; createdAt: string; updatedAt: string;
  [k: string]: unknown;
}
export interface PromptMeta {
  name: string; type: "text" | "chat"; versions: number[]; labels: string[]; tags: string[]; lastUpdatedAt: string;
  [k: string]: unknown;
}
export interface PromptVersionMetrics {
  version: number; generations: number; medianLatencyMs: number | null; tokensIn: number; tokensOut: number; costUsd: number;
  scores: Array<{ name: string; median: number; count: number }>; firstSeen: string | null; lastSeen: string | null;
  [k: string]: unknown;
}
const promptPath = (name: string) => `/v1/prompts/${encodeURIComponent(name)}`;
export const getPrompts = () => fetchJson<{ data: PromptMeta[] }>("/v1/prompts?limit=100");
export const getPromptVersions = (name: string) => fetchJson<{ versions: PromptVersion[] }>(`${promptPath(name)}/versions`);
export const getPromptMetrics = (name: string) => fetchJson<{ metrics: PromptVersionMetrics[] }>(`${promptPath(name)}/metrics`);
export const getResolvedPrompt = (name: string, version: number) => fetchJson<PromptVersion>(`${promptPath(name)}?version=${version}`);
export const getRawPrompt = (name: string, version: number) => fetchJson<PromptVersion>(`${promptPath(name)}?version=${version}&resolve=false`);
export const createPromptVersion = (body: {
  name: string; type: "text" | "chat"; prompt: string | PromptChatMessage[]; config?: unknown; labels?: string[]; tags?: string[]; commitMessage?: string;
}) => sendJson<PromptVersion>("POST", "/v1/prompts", body);
export const updatePromptLabels = (name: string, version: number, body: { newLabels?: string[]; removeLabels?: string[] }) =>
  sendJson<PromptVersion>("PATCH", `${promptPath(name)}/versions/${version}`, body);

// --- playground (P5) ------------------------------------------------------------

export interface ToolCall { id: string; name: string; arguments: string }
export type PlaygroundMessage =
  | { role: "system" | "user" | "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; content: string; toolCallId: string }
  | { type: "placeholder"; name: string };
export interface PlaygroundResult {
  output: string | null; toolCalls: ToolCall[]; model: string | null; provider: string; latencyMs: number; timeToFirstTokenMs: number | null;
  tokensIn: number | null; tokensOut: number | null; costUsd: number | null; finishReason: string | null; error: string | null; traceId: string | null;
}
export interface PlaygroundConnection { id: string; provider: string; adapter: string; models: string[] }
export const getPlaygroundConfig = () =>
  fetchJson<{ provider: string; defaultModel: string | null; configured: boolean; connections: PlaygroundConnection[] }>("/v1/playground/config");
export interface PlaygroundRunBody {
  messages: PlaygroundMessage[]; variables?: Record<string, string>; placeholders?: Record<string, unknown>;
  provider?: string; model?: string; temperature?: number; maxTokens?: number;
  tools?: unknown[]; toolChoice?: unknown; responseFormat?: unknown; trace?: boolean; promptName?: string; promptVersion?: number;
}
export const runPlayground = (body: PlaygroundRunBody) => sendJson<PlaygroundResult>("POST", "/v1/playground/run", body);

/** Streamed run: calls onDelta for each text chunk and resolves with the final result. */
export async function streamPlayground(body: PlaygroundRunBody, onDelta: (text: string) => void): Promise<PlaygroundResult> {
  const res = await fetch(`${API_BASE}/v1/playground/run`, {
    method: "POST", headers: authHeaders({ "Content-Type": "application/json" }), body: JSON.stringify({ ...body, stream: true }),
  });
  if (!res.ok || !res.body) {
    const text = await res.text();
    throw new Error((text ? (JSON.parse(text) as { error?: string }).error : null) ?? `API error: ${res.status}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let final: (PlaygroundResult & { type: string }) | null = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) !== -1) {
      const line = buf.slice(0, i).replace(/^data: /, "");
      buf = buf.slice(i + 2);
      const ev = JSON.parse(line) as { type: string; text?: string } & PlaygroundResult;
      if (ev.type === "delta" && ev.text) onDelta(ev.text);
      if (ev.type === "done" || ev.type === "error") final = ev;
    }
    if (done) break;
  }
  if (!final) throw new Error("stream ended without a result");
  if (final.type === "error") throw new Error(final.error ?? "run failed");
  return final;
}

export interface LlmConnection { id: string; provider: string; adapter: string; displaySecretKey: string; baseURL: string | null; customModels: string[]; withDefaultModels: boolean; [k: string]: unknown }
export const getLlmConnections = () => fetchJson<{ data: LlmConnection[] }>("/v1/llm-connections?limit=100");
export const upsertLlmConnection = (body: { provider: string; adapter: string; secretKey: string; baseURL?: string; customModels?: string[] }) =>
  sendJson<LlmConnection>("PUT", "/v1/llm-connections", body);
export const deleteLlmConnection = (id: string) => sendJson<{ message: string }>("DELETE", `/v1/llm-connections/${encodeURIComponent(id)}`);

// --- prompt automations & protected labels ---------------------------------------

export interface PromptAutomation {
  id: string;
  name: string;
  events: ("created" | "updated" | "deleted")[];
  promptNames: string[] | null;
  enabled: boolean;
  action: { type: "webhook" | "github-dispatch"; url: string; eventType?: string; secretPreview?: string | null; tokenPreview?: string | null };
  lastExecution: { status: string; httpStatus: number | null; error: string | null; createdAt: string } | null;
  [k: string]: unknown;
}
export interface PromptAutomationExecution { id: string; action: string; promptName: string; promptVersion: number; status: string; httpStatus: number | null; attempts: number; error: string | null; createdAt: string; [k: string]: unknown }
export const getPromptAutomations = () => fetchJson<{ automations: PromptAutomation[] }>("/v1/prompt-automations");
export const createPromptAutomation = (body: { name: string; events: string[]; promptNames?: string[]; action: Record<string, unknown> }) =>
  sendJson<PromptAutomation & { secret?: string }>("POST", "/v1/prompt-automations", body);
export const updatePromptAutomation = (id: string, body: { enabled?: boolean }) =>
  sendJson<PromptAutomation>("PATCH", `/v1/prompt-automations/${encodeURIComponent(id)}`, body);
export const deletePromptAutomation = (id: string) => sendJson<null>("DELETE", `/v1/prompt-automations/${encodeURIComponent(id)}`);
export const testPromptAutomation = (id: string) =>
  sendJson<{ status: string; httpStatus: number | null; error: string | null }>("POST", `/v1/prompt-automations/${encodeURIComponent(id)}/test`);
export const rotatePromptAutomationSecret = (id: string) =>
  sendJson<{ secret: string }>("POST", `/v1/prompt-automations/${encodeURIComponent(id)}/rotate-secret`);
export const getPromptAutomationExecutions = (id: string) =>
  fetchJson<{ executions: PromptAutomationExecution[] }>(`/v1/prompt-automations/${encodeURIComponent(id)}/executions`);
export const getProtectedLabels = () => fetchJson<{ labels: string[]; admin: boolean }>("/v1/prompt-protected-labels");
export const protectPromptLabel = (label: string) => sendJson<{ labels: string[] }>("POST", "/v1/prompt-protected-labels", { label });
export const unprotectPromptLabel = (label: string) => sendJson<null>("DELETE", `/v1/prompt-protected-labels/${encodeURIComponent(label)}`);

// --- Metrics API v2, dashboards, alerts ---------------------------------------------------

export type MetricsView = "observations" | "scores-numeric" | "scores-boolean" | "scores-categorical";
export interface MetricsFilter { column: string; operator: string; value?: unknown; type: string; key?: string }
export interface MetricsQuery {
  view: MetricsView;
  dimensions?: { field: string }[];
  metrics: { measure: string; aggregation: string }[];
  filters?: MetricsFilter[];
  timeDimension?: { granularity: string } | null;
  orderBy?: { field: string; direction: "asc" | "desc" }[] | null;
  config?: { bins?: number; row_limit?: number };
}
export type MetricsV2Row = Record<string, unknown>;

export function runMetricsQuery(q: MetricsQuery & { fromTimestamp: string; toTimestamp: string }) {
  return sendJson<{ data: MetricsV2Row[] }>("POST", "/v1/metrics/query", q);
}

export interface Widget { id?: string; title: string; chartType: "line" | "bar" | "number" | "table"; query: MetricsQuery }
export interface Dashboard { id: string; name: string; description: string; widgets: Widget[]; createdAt: string; updatedAt: string }

export const getDashboards = () => fetchJson<{ dashboards: Dashboard[] }>("/v1/dashboards");
export const getDashboard = (id: string) => fetchJson<Dashboard>(`/v1/dashboards/${encodeURIComponent(id)}`);
export const createDashboard = (b: { name: string; description?: string; widgets?: Widget[] }) => sendJson<Dashboard>("POST", "/v1/dashboards", b);
export const updateDashboard = (id: string, b: { name?: string; description?: string; widgets?: Widget[] }) =>
  sendJson<Dashboard>("PUT", `/v1/dashboards/${encodeURIComponent(id)}`, b);
export const deleteDashboard = (id: string) => sendJson<null>("DELETE", `/v1/dashboards/${encodeURIComponent(id)}`);

export interface AlertRule {
  id: string;
  name: string;
  enabled: boolean;
  query: MetricsQuery;
  windowMinutes: number;
  operator: ">" | ">=" | "<" | "<=";
  threshold: number;
  channel: "slack" | "webhook";
  displayUrl: string;
  hasSecret: boolean;
  cooldownMinutes: number;
  state: "ok" | "firing";
  lastValue: number | null;
  lastEvaluatedAt: string | null;
  lastNotifiedAt: string | null;
}
export interface AlertEvent {
  id: string; status: string; value: number | null; threshold: number; delivery: string;
  httpStatus: number | null; attempts: number; error: string | null; createdAt: string;
}
export type AlertInput = Pick<AlertRule, "name" | "query" | "windowMinutes" | "operator" | "threshold" | "channel" | "cooldownMinutes"> & { url: string; secret?: string };

export const getAlerts = () => fetchJson<{ alerts: AlertRule[] }>("/v1/alerts");
export const createAlert = (b: AlertInput) => sendJson<AlertRule>("POST", "/v1/alerts", b);
export const updateAlert = (id: string, b: Partial<AlertInput> & { enabled?: boolean }) => sendJson<AlertRule>("PATCH", `/v1/alerts/${encodeURIComponent(id)}`, b);
export const deleteAlert = (id: string) => sendJson<null>("DELETE", `/v1/alerts/${encodeURIComponent(id)}`);
export const testAlert = (id: string) => sendJson<{ delivered: boolean; httpStatus: number | null; error: string | null }>("POST", `/v1/alerts/${encodeURIComponent(id)}/test`);
export const getAlertEvents = (id: string) => fetchJson<{ events: AlertEvent[] }>(`/v1/alerts/${encodeURIComponent(id)}/events`);
export const evaluateAlertsNow = () => sendJson<{ results: { id: string; value: number | null; state: string; notified: string | null }[] }>("POST", "/v1/alerts/evaluate");

// --- projects (multi-project) ----------------------------------------------------

export interface Project { id: string; name: string; createdAt: string; traceCount: number; lastTraceAt: string | null; keyCount: number; [k: string]: unknown }
export interface ApiKey { id: string; projectId: string; publicKey: string; secretHint: string; note: string | null; createdAt: string; lastUsedAt: string | null; revokedAt: string | null; [k: string]: unknown }

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method, headers: authHeaders({ "Content-Type": "application/json" }), body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error ?? `API error: ${res.status}`);
  return data as T;
}

export const whoami = () => fetchJson<{ kind: "admin" | "capture" | "project"; projectId: string }>("/v1/whoami");
export const getEnvironments = () => fetchJson<{ environments: { name: string; traceCount: number; lastAt: string }[] }>("/v1/environments");
export const getProjects = () => fetchJson<{ projects: Project[] }>("/v1/projects");
export const createProject = (name: string, id?: string) => send<Project>("POST", "/v1/projects", { name, ...(id ? { id } : {}) });
export const renameProject = (id: string, name: string) => send<Project>("PATCH", `/v1/projects/${encodeURIComponent(id)}`, { name });
export const deleteProject = (id: string) => send<null>("DELETE", `/v1/projects/${encodeURIComponent(id)}`);
export const getApiKeys = (projectId: string) => fetchJson<{ apiKeys: ApiKey[] }>(`/v1/projects/${encodeURIComponent(projectId)}/api-keys`);
export const createApiKey = (projectId: string, note?: string) =>
  send<ApiKey & { secretKey: string }>("POST", `/v1/projects/${encodeURIComponent(projectId)}/api-keys`, { note });
export const revokeApiKey = (projectId: string, keyId: string) =>
  send<null>("DELETE", `/v1/projects/${encodeURIComponent(projectId)}/api-keys/${encodeURIComponent(keyId)}`);
/** Where SDKs should send traces: the API base, or this page's origin when served same-origin. */
export const apiBaseUrl = () => API_BASE || window.location.origin;
