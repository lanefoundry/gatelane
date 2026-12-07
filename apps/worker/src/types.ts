/** Cloudflare Workers environment bindings. */
export interface Env {
  DB: D1Database;
  CAPTURES: R2Bucket;
  GATELANE_KV: KVNamespace;
  GATELANE_CAPTURE_TOKEN: string;
  GATELANE_JUDGE_PROVIDER: string;
  GATELANE_JUDGE_API_KEY: string;
  GATELANE_JUDGE_MODEL: string;
  /** Workers AI binding (`[ai] binding = "AI"`), used when GATELANE_JUDGE_PROVIDER is "workers-ai". */
  AI?: Ai;
  /** Optional base URL for an OpenAI-compatible or proxied judge endpoint. */
  GATELANE_JUDGE_BASE_URL?: string;
  /** Hugging Face-style text classifier (e.g. Prompt Guard) for `hf-classifier` evaluators. */
  GATELANE_CLASSIFIER_URL?: string;
  GATELANE_CLASSIFIER_TOKEN?: string;
  /** Admin token: may also change protected prompt labels. Accepted wherever the capture token is. */
  GATELANE_ADMIN_TOKEN?: string;
  /** 64 hex characters; encrypts stored webhook secrets, GitHub tokens and LLM API keys. */
  GATELANE_ENCRYPTION_KEY?: string;
  /** Base delay for webhook retries in ms (default 1000; attempts at 0, 1x, 4x). */
  GATELANE_WEBHOOK_BACKOFF_MS?: string;
}

export interface CaptureRecord {
  id: string;
  traceId: string;
  prompt: ChatMessage[];
  response: unknown;
  model: string;
  provider: string;
  costCents: number;
  latencyMs: number;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface CaptureInput {
  prompt: Array<{ role: string; content: string }>;
  model: string;
  provider?: string;
  metadata?: Record<string, unknown>;
}

export interface AuditLogEntry {
  id: string;
  action: string;
  resourceType: string;
  resourceId: string;
  actor: string;
  detail: Record<string, unknown>;
  createdAt: string;
}
