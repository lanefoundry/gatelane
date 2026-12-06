/**
 * Prompt management store (Langfuse-compatible semantics).
 *
 * - Creating a prompt with an existing name adds a new immutable version.
 * - Labels point at one version each and move when reassigned; `latest`
 *   is reserved and always resolves to the highest version.
 * - Fetching without label or version returns the `production` version;
 *   a missing label is a 404, never a fallback.
 * - Text prompts can embed other text prompts with
 *   `@@@langfusePrompt:name=<name>|version=<n>@@@` or `|label=<label>@@@`,
 *   resolved on read unless `resolve=false`.
 */
import type { Env } from "./types.js";
import { ValidationError } from "./tracing-store.js";

export class PromptNotFound extends Error {}

export type PromptType = "text" | "chat";
export type ChatMessage = { role: string; content: string; type?: "chatmessage" } | { type: "placeholder"; name: string };

export interface PromptRecord {
  id: string;
  name: string;
  version: number;
  type: PromptType;
  prompt: string | ChatMessage[];
  config: unknown;
  labels: string[];
  tags: string[];
  commitMessage: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  resolutionGraph: ResolutionGraph | null;
}

export interface ResolutionGraph {
  root: { name: string; version: number };
  dependencies: Array<{ parent: { name: string; version: number }; child: { name: string; version: number } }>;
}

export interface CreatePromptInput {
  name: string;
  type?: PromptType;
  prompt: unknown;
  config?: unknown;
  labels?: string[] | null;
  tags?: string[] | null;
  commitMessage?: string | null;
  createdBy?: string | null;
}

type Row = Record<string, unknown>;
const nowIso = () => new Date().toISOString();
export const LATEST = "latest";
export const PRODUCTION = "production";
const MAX_NAME = 255;
const MAX_TAGS = 200;
const MAX_RESOLVE_DEPTH = 5;
const REFERENCE = /@@@langfusePrompt:([^@]*?)@@@/g;

function parseJson<T>(v: unknown, fallback: T): T {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

function checkLabels(labels: unknown, field: string): string[] {
  if (labels === undefined || labels === null) return [];
  if (!Array.isArray(labels) || labels.some((l) => typeof l !== "string" || !l.trim())) {
    throw new ValidationError(`${field} must be an array of non-empty strings`);
  }
  if (labels.includes(LATEST)) throw new ValidationError(`"${LATEST}" is reserved and managed automatically`);
  return [...new Set(labels as string[])];
}

function checkPrompt(type: PromptType, prompt: unknown): string | ChatMessage[] {
  if (type === "text") {
    if (typeof prompt !== "string") throw new ValidationError("text prompt must be a string");
    return prompt;
  }
  if (!Array.isArray(prompt)) throw new ValidationError("chat prompt must be an array of messages");
  return prompt.map((m, i) => {
    const msg = m as Record<string, unknown>;
    if (msg?.type === "placeholder") {
      if (typeof msg.name !== "string" || !msg.name) throw new ValidationError(`message ${i}: placeholder needs a name`);
      return { type: "placeholder", name: msg.name };
    }
    if (typeof msg?.role !== "string" || typeof msg?.content !== "string") {
      throw new ValidationError(`message ${i}: needs string role and content (or type "placeholder" with a name)`);
    }
    return { role: msg.role, content: msg.content };
  });
}

async function labelsByVersion(env: Env, name: string): Promise<Map<number, string[]>> {
  const { results } = await env.DB.prepare("SELECT label, version FROM prompt_labels WHERE name = ? ORDER BY label")
    .bind(name).all<{ label: string; version: number }>();
  const out = new Map<number, string[]>();
  for (const r of results) out.set(Number(r.version), [...(out.get(Number(r.version)) ?? []), r.label]);
  return out;
}

async function latestVersion(env: Env, name: string): Promise<number | null> {
  const r = await env.DB.prepare("SELECT MAX(version) AS v FROM prompts WHERE name = ?").bind(name).first<{ v: number | null }>();
  return r?.v == null ? null : Number(r.v);
}

async function tagsFor(env: Env, name: string): Promise<string[]> {
  const r = await env.DB.prepare("SELECT tags FROM prompt_tags WHERE name = ?").bind(name).first<{ tags: string }>();
  return parseJson<string[]>(r?.tags, []);
}

function toRecord(r: Row, labels: string[], tags: string[], latest: number | null): PromptRecord {
  const version = Number(r.version);
  return {
    id: String(r.id),
    name: String(r.name),
    version,
    type: r.type as PromptType,
    prompt: parseJson<string | ChatMessage[]>(r.prompt, ""),
    config: parseJson<unknown>(r.config, {}),
    labels: version === latest ? [...labels, LATEST] : labels,
    tags,
    commitMessage: (r.commit_message as string | null) ?? null,
    createdBy: (r.created_by as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    resolutionGraph: null,
  };
}

async function loadVersion(env: Env, name: string, version: number): Promise<PromptRecord> {
  const row = await env.DB.prepare("SELECT * FROM prompts WHERE name = ? AND version = ?").bind(name, version).first<Row>();
  if (!row) throw new PromptNotFound(`prompt "${name}" version ${version} not found`);
  const [labels, tags, latest] = await Promise.all([labelsByVersion(env, name), tagsFor(env, name), latestVersion(env, name)]);
  return toRecord(row, labels.get(version) ?? [], tags, latest);
}

/** Version a label points at (`latest` = highest version). */
async function versionForLabel(env: Env, name: string, label: string): Promise<number> {
  if (label === LATEST) {
    const v = await latestVersion(env, name);
    if (v === null) throw new PromptNotFound(`prompt "${name}" not found`);
    return v;
  }
  const r = await env.DB.prepare("SELECT version FROM prompt_labels WHERE name = ? AND label = ?").bind(name, label)
    .first<{ version: number }>();
  if (!r) throw new PromptNotFound(`prompt "${name}" has no version labeled "${label}"`);
  return Number(r.version);
}

async function setLabels(env: Env, name: string, version: number, labels: string[], ts: string) {
  for (const label of labels) {
    await env.DB.prepare(
      `INSERT INTO prompt_labels (name, label, version, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (name, label) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at`,
    ).bind(name, label, version, ts).run();
  }
}

export async function createPrompt(env: Env, input: CreatePromptInput): Promise<PromptRecord> {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > MAX_NAME) throw new ValidationError(`name is required (at most ${MAX_NAME} characters)`);
  if (input.type !== undefined && input.type !== "text" && input.type !== "chat") {
    throw new ValidationError('type must be "text" or "chat"');
  }
  const type: PromptType = input.type ?? (Array.isArray(input.prompt) ? "chat" : "text");
  const prompt = checkPrompt(type, input.prompt);
  const labels = checkLabels(input.labels, "labels");
  let tags: string[] | null = null;
  if (input.tags !== undefined && input.tags !== null) {
    if (!Array.isArray(input.tags) || input.tags.some((t) => typeof t !== "string")) throw new ValidationError("tags must be an array of strings");
    if (input.tags.length > MAX_TAGS) throw new ValidationError(`at most ${MAX_TAGS} tags`);
    tags = [...new Set(input.tags)];
  }

  const existing = await env.DB.prepare("SELECT type FROM prompts WHERE name = ? LIMIT 1").bind(name).first<{ type: string }>();
  if (existing && existing.type !== type) {
    throw new ValidationError(`prompt "${name}" is a ${existing.type} prompt; the type cannot change between versions`);
  }

  const ts = nowIso();
  const id = crypto.randomUUID();
  // Version allocation and insert in one statement; UNIQUE (name, version) guards concurrent creates.
  await env.DB.prepare(
    `INSERT INTO prompts (id, name, version, type, prompt, config, commit_message, created_by, created_at, updated_at)
     SELECT ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?, ?, ?, ? FROM prompts WHERE name = ?`,
  ).bind(
    id, name, type, JSON.stringify(prompt), JSON.stringify(input.config ?? {}),
    input.commitMessage ?? null, input.createdBy ?? null, ts, ts, name,
  ).run();
  const row = await env.DB.prepare("SELECT version FROM prompts WHERE id = ?").bind(id).first<{ version: number }>();
  const version = Number(row!.version);
  await setLabels(env, name, version, labels, ts);
  if (tags !== null) {
    await env.DB.prepare("INSERT INTO prompt_tags (name, tags) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET tags = excluded.tags")
      .bind(name, JSON.stringify(tags)).run();
  }
  return loadVersion(env, name, version);
}

export async function updatePromptLabels(
  env: Env,
  name: string,
  version: number,
  body: { newLabels?: unknown; removeLabels?: unknown },
): Promise<PromptRecord> {
  const add = checkLabels(body.newLabels, "newLabels");
  const remove = checkLabels(body.removeLabels, "removeLabels");
  await loadVersion(env, name, version); // 404 if missing
  const ts = nowIso();
  await setLabels(env, name, version, add, ts);
  for (const label of remove) {
    await env.DB.prepare("DELETE FROM prompt_labels WHERE name = ? AND label = ? AND version = ?").bind(name, label, version).run();
  }
  await env.DB.prepare("UPDATE prompts SET updated_at = ? WHERE name = ? AND version = ?").bind(ts, name, version).run();
  return loadVersion(env, name, version);
}

export async function getPrompt(
  env: Env,
  name: string,
  opts: { version?: number; label?: string; resolve?: boolean } = {},
): Promise<PromptRecord> {
  if (opts.version !== undefined && opts.label !== undefined) {
    throw new ValidationError("pass either version or label, not both");
  }
  const version = opts.version ?? (await versionForLabel(env, name, opts.label ?? PRODUCTION));
  const record = await loadVersion(env, name, version);
  if (opts.resolve === false || !hasReferences(record.prompt)) return record;
  return resolvePrompt(env, record);
}

function hasReferences(p: string | ChatMessage[]): boolean {
  const texts = typeof p === "string" ? [p] : p.map((m) => ("content" in m ? m.content : ""));
  return texts.some((t) => t.includes("@@@langfusePrompt:"));
}

function parseReference(spec: string): { name: string; version?: number; label?: string } {
  const out: { name?: string; version?: number; label?: string } = {};
  for (const part of spec.split("|")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "name") out.name = v;
    else if (k === "version") out.version = Number(v);
    else if (k === "label") out.label = v;
  }
  if (!out.name) throw new ValidationError(`prompt reference "${spec}" has no name`);
  if (out.version !== undefined && !Number.isInteger(out.version)) throw new ValidationError(`prompt reference "${spec}" has a bad version`);
  return out as { name: string; version?: number; label?: string };
}

/** Replace prompt references with the referenced text prompts, recursively. */
async function resolvePrompt(env: Env, record: PromptRecord): Promise<PromptRecord> {
  const deps: ResolutionGraph["dependencies"] = [];
  const expand = async (text: string, parent: { name: string; version: number }, stack: string[]): Promise<string> => {
    const matches = [...text.matchAll(REFERENCE)];
    if (matches.length === 0) return text;
    if (stack.length > MAX_RESOLVE_DEPTH) throw new ValidationError(`prompt references nest deeper than ${MAX_RESOLVE_DEPTH} levels`);
    let out = "";
    let last = 0;
    for (const m of matches) {
      const ref = parseReference(m[1]!);
      const child = await getPrompt(env, ref.name, {
        ...(ref.version !== undefined ? { version: ref.version } : { label: ref.label ?? PRODUCTION }),
        resolve: false,
      });
      if (child.type !== "text") throw new ValidationError(`prompt reference "${ref.name}" must point at a text prompt`);
      const key = `${child.name}@${child.version}`;
      if (stack.includes(key)) throw new ValidationError(`circular prompt reference: ${[...stack, key].join(" → ")}`);
      deps.push({ parent, child: { name: child.name, version: child.version } });
      out += text.slice(last, m.index) + (await expand(child.prompt as string, { name: child.name, version: child.version }, [...stack, key]));
      last = m.index! + m[0].length;
    }
    return out + text.slice(last);
  };
  const root = { name: record.name, version: record.version };
  const stack = [`${record.name}@${record.version}`];
  const prompt =
    typeof record.prompt === "string"
      ? await expand(record.prompt, root, stack)
      : await Promise.all(record.prompt.map(async (m) => ("content" in m ? { ...m, content: await expand(m.content, root, stack) } : m)));
  return { ...record, prompt, resolutionGraph: deps.length ? { root, dependencies: deps } : null };
}

/** Expand prompt references inside free text (used by the playground before a run). */
export async function resolveReferences(env: Env, text: string): Promise<string> {
  if (!text.includes("@@@langfusePrompt:")) return text;
  const inline = { name: "(inline)", version: 0, prompt: text } as PromptRecord;
  return (await resolvePrompt(env, inline)).prompt as string;
}

export interface PromptMeta {
  name: string;
  type: PromptType;
  versions: number[];
  labels: string[];
  tags: string[];
  lastUpdatedAt: string;
  lastConfig: unknown;
}

export async function listPrompts(
  env: Env,
  q: { name?: string; label?: string; tag?: string; page?: number; limit?: number },
): Promise<{ data: PromptMeta[]; meta: { page: number; limit: number; totalItems: number; totalPages: number } }> {
  const page = Math.max(1, q.page ?? 1);
  const limit = Math.min(100, Math.max(1, q.limit ?? 10));
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (q.name) { clauses.push("p.name = ?"); params.push(q.name); }
  if (q.tag) {
    clauses.push("EXISTS (SELECT 1 FROM prompt_tags t, json_each(t.tags) WHERE t.name = p.name AND json_each.value = ?)");
    params.push(q.tag);
  }
  if (q.label && q.label !== LATEST) {
    clauses.push("EXISTS (SELECT 1 FROM prompt_labels l WHERE l.name = p.name AND l.label = ?)");
    params.push(q.label);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const total = await env.DB.prepare(`SELECT COUNT(DISTINCT p.name) AS n FROM prompts p ${where}`).bind(...params).first<{ n: number }>();
  const { results } = await env.DB.prepare(
    `SELECT p.name, MAX(p.updated_at) AS last_updated FROM prompts p ${where}
     GROUP BY p.name ORDER BY last_updated DESC LIMIT ? OFFSET ?`,
  ).bind(...params, limit, (page - 1) * limit).all<{ name: string; last_updated: string }>();

  const data: PromptMeta[] = [];
  for (const r of results) {
    const versions = await env.DB.prepare("SELECT version, type, config FROM prompts WHERE name = ? ORDER BY version ASC")
      .bind(r.name).all<{ version: number; type: string; config: string }>();
    const labelMap = await labelsByVersion(env, r.name);
    const last = versions.results[versions.results.length - 1]!;
    data.push({
      name: r.name,
      type: last.type as PromptType,
      versions: versions.results.map((v) => Number(v.version)),
      labels: [...new Set([...[...labelMap.values()].flat(), LATEST])].sort(),
      tags: await tagsFor(env, r.name),
      lastUpdatedAt: r.last_updated,
      lastConfig: parseJson<unknown>(last.config, {}),
    });
  }
  const totalItems = Number(total?.n ?? 0);
  return { data, meta: { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) } };
}

/** Delete versions: one version, every version carrying a label, or the whole prompt. Returns the count. */
export async function deletePrompt(env: Env, name: string, opts: { version?: number; label?: string }): Promise<number> {
  let versions: number[];
  if (opts.version !== undefined) versions = [opts.version];
  else if (opts.label !== undefined) versions = [await versionForLabel(env, name, opts.label)];
  else {
    const { results } = await env.DB.prepare("SELECT version FROM prompts WHERE name = ?").bind(name).all<{ version: number }>();
    versions = results.map((r) => Number(r.version));
  }
  let deleted = 0;
  for (const v of versions) {
    const r = await env.DB.prepare("DELETE FROM prompts WHERE name = ? AND version = ?").bind(name, v).run();
    deleted += Number(r.meta?.changes ?? 0);
    await env.DB.prepare("DELETE FROM prompt_labels WHERE name = ? AND version = ?").bind(name, v).run();
  }
  if (deleted === 0) throw new PromptNotFound(`prompt "${name}" not found`);
  if ((await latestVersion(env, name)) === null) {
    await env.DB.prepare("DELETE FROM prompt_tags WHERE name = ?").bind(name).run();
  }
  return deleted;
}

/** All versions of a prompt, newest first, with labels (for the dashboard). */
export async function listVersions(env: Env, name: string): Promise<PromptRecord[]> {
  const { results } = await env.DB.prepare("SELECT * FROM prompts WHERE name = ? ORDER BY version DESC").bind(name).all<Row>();
  if (results.length === 0) throw new PromptNotFound(`prompt "${name}" not found`);
  const [labels, tags] = await Promise.all([labelsByVersion(env, name), tagsFor(env, name)]);
  const latest = Number(results[0]!.version);
  return results.map((r) => toRecord(r, labels.get(Number(r.version)) ?? [], tags, latest));
}

export interface VersionMetrics {
  version: number;
  generations: number;
  medianLatencyMs: number | null;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  scores: Array<{ name: string; median: number; count: number }>;
  firstSeen: string | null;
  lastSeen: string | null;
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Per-version usage of a prompt, from observations linked by prompt name + version. */
export async function promptMetrics(env: Env, name: string): Promise<VersionMetrics[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, prompt_version, start_time, end_time, tokens_in, tokens_out, cost_usd
     FROM observations WHERE prompt_name = ? AND prompt_version IS NOT NULL`,
  ).bind(name).all<Row>();
  const { results: scoreRows } = await env.DB.prepare(
    `SELECT o.prompt_version, s.name, s.value FROM scores s JOIN observations o ON o.id = s.observation_id
     WHERE o.prompt_name = ? AND s.data_type IN ('NUMERIC', 'BOOLEAN') AND s.value IS NOT NULL`,
  ).bind(name).all<Row>();

  const byVersion = new Map<number, Row[]>();
  for (const r of results) byVersion.set(Number(r.prompt_version), [...(byVersion.get(Number(r.prompt_version)) ?? []), r]);
  const out: VersionMetrics[] = [];
  for (const [version, rows] of [...byVersion.entries()].sort((a, b) => b[0] - a[0])) {
    const latencies = rows
      .filter((r) => r.end_time)
      .map((r) => Date.parse(String(r.end_time)) - Date.parse(String(r.start_time)));
    const scoresByName = new Map<string, number[]>();
    for (const s of scoreRows.filter((s) => Number(s.prompt_version) === version)) {
      scoresByName.set(String(s.name), [...(scoresByName.get(String(s.name)) ?? []), Number(s.value)]);
    }
    const starts = rows.map((r) => String(r.start_time)).sort();
    out.push({
      version,
      generations: rows.length,
      medianLatencyMs: median(latencies),
      tokensIn: rows.reduce((a, r) => a + Number(r.tokens_in ?? 0), 0),
      tokensOut: rows.reduce((a, r) => a + Number(r.tokens_out ?? 0), 0),
      costUsd: rows.reduce((a, r) => a + Number(r.cost_usd ?? 0), 0),
      scores: [...scoresByName.entries()].map(([n, v]) => ({ name: n, median: median(v)!, count: v.length })),
      firstSeen: starts[0] ?? null,
      lastSeen: starts[starts.length - 1] ?? null,
    });
  }
  return out;
}
