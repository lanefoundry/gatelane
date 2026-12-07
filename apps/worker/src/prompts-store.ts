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

export async function labelsByVersion(env: Env, projectId: string, name: string): Promise<Map<number, string[]>> {
  const { results } = await env.DB.prepare("SELECT label, version FROM prompt_labels WHERE project_id = ? AND name = ? ORDER BY label")
    .bind(projectId, name).all<{ label: string; version: number }>();
  const out = new Map<number, string[]>();
  for (const r of results) out.set(Number(r.version), [...(out.get(Number(r.version)) ?? []), r.label]);
  return out;
}

async function latestVersion(env: Env, projectId: string, name: string): Promise<number | null> {
  const r = await env.DB.prepare("SELECT MAX(version) AS v FROM prompts WHERE project_id = ? AND name = ?").bind(projectId, name).first<{ v: number | null }>();
  return r?.v == null ? null : Number(r.v);
}

async function tagsFor(env: Env, projectId: string, name: string): Promise<string[]> {
  const r = await env.DB.prepare("SELECT tags FROM prompt_tags WHERE project_id = ? AND name = ?").bind(projectId, name).first<{ tags: string }>();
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

async function loadVersion(env: Env, projectId: string, name: string, version: number): Promise<PromptRecord> {
  const row = await env.DB.prepare("SELECT * FROM prompts WHERE project_id = ? AND name = ? AND version = ?").bind(projectId, name, version).first<Row>();
  if (!row) throw new PromptNotFound(`prompt "${name}" version ${version} not found`);
  const [labels, tags, latest] = await Promise.all([labelsByVersion(env, projectId, name), tagsFor(env, projectId, name), latestVersion(env, projectId, name)]);
  return toRecord(row, labels.get(version) ?? [], tags, latest);
}

/** Version a label points at (`latest` = highest version). */
async function versionForLabel(env: Env, projectId: string, name: string, label: string): Promise<number> {
  if (label === LATEST) {
    const v = await latestVersion(env, projectId, name);
    if (v === null) throw new PromptNotFound(`prompt "${name}" not found`);
    return v;
  }
  const r = await env.DB.prepare("SELECT version FROM prompt_labels WHERE project_id = ? AND name = ? AND label = ?").bind(projectId, name, label)
    .first<{ version: number }>();
  if (!r) throw new PromptNotFound(`prompt "${name}" has no version labeled "${label}"`);
  return Number(r.version);
}

async function setLabels(env: Env, projectId: string, name: string, version: number, labels: string[], ts: string) {
  for (const label of labels) {
    await env.DB.prepare(
      `INSERT INTO prompt_labels (project_id, name, label, version, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id, name, label) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at`,
    ).bind(projectId, name, label, version, ts).run();
  }
}

export async function createPrompt(env: Env, projectId: string, input: CreatePromptInput): Promise<PromptRecord> {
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

  const existing = await env.DB.prepare("SELECT type FROM prompts WHERE project_id = ? AND name = ? LIMIT 1").bind(projectId, name).first<{ type: string }>();
  if (existing && existing.type !== type) {
    throw new ValidationError(`prompt "${name}" is a ${existing.type} prompt; the type cannot change between versions`);
  }

  const ts = nowIso();
  const id = crypto.randomUUID();
  // Version allocation and insert in one statement; UNIQUE (name, version) guards concurrent creates.
  await env.DB.prepare(
    `INSERT INTO prompts (id, project_id, name, version, type, prompt, config, commit_message, created_by, created_at, updated_at)
     SELECT ?, ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?, ?, ?, ? FROM prompts WHERE project_id = ? AND name = ?`,
  ).bind(
    id, projectId, name, type, JSON.stringify(prompt), JSON.stringify(input.config ?? {}),
    input.commitMessage ?? null, input.createdBy ?? null, ts, ts, projectId, name,
  ).run();
  const row = await env.DB.prepare("SELECT version FROM prompts WHERE id = ?").bind(id).first<{ version: number }>();
  const version = Number(row!.version);
  await setLabels(env, projectId, name, version, labels, ts);
  if (tags !== null) {
    await env.DB.prepare("INSERT INTO prompt_tags (project_id, name, tags) VALUES (?, ?, ?) ON CONFLICT (project_id, name) DO UPDATE SET tags = excluded.tags")
      .bind(projectId, name, JSON.stringify(tags)).run();
  }
  return loadVersion(env, projectId, name, version);
}

export async function updatePromptLabels(
  env: Env,
  projectId: string,
  name: string,
  version: number,
  body: { newLabels?: unknown; removeLabels?: unknown },
): Promise<PromptRecord> {
  const add = checkLabels(body.newLabels, "newLabels");
  const remove = checkLabels(body.removeLabels, "removeLabels");
  await loadVersion(env, projectId, name, version); // 404 if missing
  const ts = nowIso();
  await setLabels(env, projectId, name, version, add, ts);
  for (const label of remove) {
    await env.DB.prepare("DELETE FROM prompt_labels WHERE project_id = ? AND name = ? AND label = ? AND version = ?").bind(projectId, name, label, version).run();
  }
  await env.DB.prepare("UPDATE prompts SET updated_at = ? WHERE project_id = ? AND name = ? AND version = ?").bind(ts, projectId, name, version).run();
  return loadVersion(env, projectId, name, version);
}

export async function getPrompt(
  env: Env,
  projectId: string,
  name: string,
  opts: { version?: number; label?: string; resolve?: boolean } = {},
): Promise<PromptRecord> {
  if (opts.version !== undefined && opts.label !== undefined) {
    throw new ValidationError("pass either version or label, not both");
  }
  const version = opts.version ?? (await versionForLabel(env, projectId, name, opts.label ?? PRODUCTION));
  const record = await loadVersion(env, projectId, name, version);
  if (opts.resolve === false || !hasReferences(record.prompt)) return record;
  return resolvePrompt(env, projectId, record);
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
async function resolvePrompt(env: Env, projectId: string, record: PromptRecord): Promise<PromptRecord> {
  const deps: ResolutionGraph["dependencies"] = [];
  const expand = async (text: string, parent: { name: string; version: number }, stack: string[]): Promise<string> => {
    const matches = [...text.matchAll(REFERENCE)];
    if (matches.length === 0) return text;
    if (stack.length > MAX_RESOLVE_DEPTH) throw new ValidationError(`prompt references nest deeper than ${MAX_RESOLVE_DEPTH} levels`);
    let out = "";
    let last = 0;
    for (const m of matches) {
      const ref = parseReference(m[1]!);
      const child = await getPrompt(env, projectId, ref.name, {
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
export async function resolveReferences(env: Env, projectId: string, text: string): Promise<string> {
  if (!text.includes("@@@langfusePrompt:")) return text;
  const inline = { name: "(inline)", version: 0, prompt: text } as PromptRecord;
  return (await resolvePrompt(env, projectId, inline)).prompt as string;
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
  projectId: string,
  q: { name?: string; label?: string; tag?: string; page?: number; limit?: number },
): Promise<{ data: PromptMeta[]; meta: { page: number; limit: number; totalItems: number; totalPages: number } }> {
  const page = Math.max(1, q.page ?? 1);
  const limit = Math.min(100, Math.max(1, q.limit ?? 10));
  const clauses: string[] = ["p.project_id = ?"];
  const params: unknown[] = [projectId];
  if (q.name) { clauses.push("p.name = ?"); params.push(q.name); }
  if (q.tag) {
    clauses.push("EXISTS (SELECT 1 FROM prompt_tags t, json_each(t.tags) WHERE t.project_id = p.project_id AND t.name = p.name AND json_each.value = ?)");
    params.push(q.tag);
  }
  if (q.label && q.label !== LATEST) {
    clauses.push("EXISTS (SELECT 1 FROM prompt_labels l WHERE l.project_id = p.project_id AND l.name = p.name AND l.label = ?)");
    params.push(q.label);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const total = await env.DB.prepare(`SELECT COUNT(DISTINCT p.name) AS n FROM prompts p ${where}`).bind(...params).first<{ n: number }>();
  const { results } = await env.DB.prepare(
    `SELECT p.name, MAX(p.updated_at) AS last_updated FROM prompts p ${where}
     GROUP BY p.name ORDER BY last_updated DESC LIMIT ? OFFSET ?`,
  ).bind(...params, limit, (page - 1) * limit).all<{ name: string; last_updated: string }>();

  const data: PromptMeta[] = [];
  for (const r of results) {
    const versions = await env.DB.prepare("SELECT version, type, config FROM prompts WHERE project_id = ? AND name = ? ORDER BY version ASC")
      .bind(projectId, r.name).all<{ version: number; type: string; config: string }>();
    const labelMap = await labelsByVersion(env, projectId, r.name);
    const last = versions.results[versions.results.length - 1]!;
    data.push({
      name: r.name,
      type: last.type as PromptType,
      versions: versions.results.map((v) => Number(v.version)),
      labels: [...new Set([...[...labelMap.values()].flat(), LATEST])].sort(),
      tags: await tagsFor(env, projectId, r.name),
      lastUpdatedAt: r.last_updated,
      lastConfig: parseJson<unknown>(last.config, {}),
    });
  }
  const totalItems = Number(total?.n ?? 0);
  return { data, meta: { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) } };
}

/** Delete versions: one version, every version carrying a label, or the whole prompt. Returns the count. */
export async function deletePrompt(env: Env, projectId: string, name: string, opts: { version?: number; label?: string }): Promise<number> {
  let versions: number[];
  if (opts.version !== undefined) versions = [opts.version];
  else if (opts.label !== undefined) versions = [await versionForLabel(env, projectId, name, opts.label)];
  else {
    const { results } = await env.DB.prepare("SELECT version FROM prompts WHERE project_id = ? AND name = ?").bind(projectId, name).all<{ version: number }>();
    versions = results.map((r) => Number(r.version));
  }
  let deleted = 0;
  for (const v of versions) {
    const r = await env.DB.prepare("DELETE FROM prompts WHERE project_id = ? AND name = ? AND version = ?").bind(projectId, name, v).run();
    deleted += Number(r.meta?.changes ?? 0);
    await env.DB.prepare("DELETE FROM prompt_labels WHERE project_id = ? AND name = ? AND version = ?").bind(projectId, name, v).run();
  }
  if (deleted === 0) throw new PromptNotFound(`prompt "${name}" not found`);
  if ((await latestVersion(env, projectId, name)) === null) {
    await env.DB.prepare("DELETE FROM prompt_tags WHERE project_id = ? AND name = ?").bind(projectId, name).run();
  }
  return deleted;
}

/** All versions of a prompt, newest first, with labels (for the dashboard). */
export async function listVersions(env: Env, projectId: string, name: string): Promise<PromptRecord[]> {
  const { results } = await env.DB.prepare("SELECT * FROM prompts WHERE project_id = ? AND name = ? ORDER BY version DESC").bind(projectId, name).all<Row>();
  if (results.length === 0) throw new PromptNotFound(`prompt "${name}" not found`);
  const [labels, tags] = await Promise.all([labelsByVersion(env, projectId, name), tagsFor(env, projectId, name)]);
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
export async function promptMetrics(env: Env, projectId: string, name: string): Promise<VersionMetrics[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, prompt_version, start_time, end_time, tokens_in, tokens_out, cost_usd
     FROM observations WHERE project_id = ? AND prompt_name = ? AND prompt_version IS NOT NULL`,
  ).bind(projectId, name).all<Row>();
  const { results: scoreRows } = await env.DB.prepare(
    `SELECT o.prompt_version, s.name, s.value FROM scores s JOIN observations o ON o.id = s.observation_id
     WHERE o.project_id = ? AND o.prompt_name = ? AND s.data_type IN ('NUMERIC', 'BOOLEAN') AND s.value IS NOT NULL`,
  ).bind(projectId, name).all<Row>();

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

// --- protected labels -----------------------------------------------------------

export class LabelProtected extends Error {}

export async function listProtectedLabels(env: Env, projectId: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT label FROM prompt_protected_labels WHERE project_id = ? ORDER BY label").bind(projectId).all<{ label: string }>();
  return results.map((r) => r.label);
}

export async function protectLabel(env: Env, projectId: string, label: string): Promise<void> {
  const [l] = checkLabels([label], "label");
  if (!l) throw new ValidationError("label is required");
  if (l === LATEST) throw new ValidationError('"latest" is set automatically and cannot be protected');
  await env.DB.prepare("INSERT OR IGNORE INTO prompt_protected_labels (project_id, label) VALUES (?, ?)").bind(projectId, l).run();
}

export async function unprotectLabel(env: Env, projectId: string, label: string): Promise<void> {
  await env.DB.prepare("DELETE FROM prompt_protected_labels WHERE project_id = ? AND label = ?").bind(projectId, label).run();
}

/** Throw unless the caller is an admin or none of `labels` is protected. */
export async function assertLabelsChangeable(env: Env, projectId: string, labels: Iterable<string>, admin: boolean): Promise<void> {
  if (admin) return;
  const wanted = new Set(labels);
  if (wanted.size === 0) return;
  const hit = (await listProtectedLabels(env, projectId)).filter((l) => wanted.has(l));
  if (hit.length) {
    throw new LabelProtected(`label${hit.length > 1 ? "s" : ""} ${hit.map((l) => `"${l}"`).join(", ")} protected: only an admin token may change ${hit.length > 1 ? "them" : "it"}`);
  }
}

/** Labels carried by the versions a delete would remove. */
export async function labelsOfVersions(env: Env, projectId: string, name: string, opts: { version?: number; label?: string }): Promise<string[]> {
  const map = await labelsByVersion(env, projectId, name);
  if (opts.label !== undefined) {
    // Deleting by label deletes the whole version, so every label on it counts
    // (including the one named, which may be the implicit "latest").
    let version: number;
    try {
      version = await versionForLabel(env, projectId, name, opts.label);
    } catch (err) {
      if (err instanceof PromptNotFound) return [];
      throw err;
    }
    return [...new Set([opts.label, ...(map.get(version) ?? [])])];
  }
  if (opts.version !== undefined) return map.get(opts.version) ?? [];
  return [...map.values()].flat();
}

// --- v3 list ------------------------------------------------------------------

export interface PromptMetaV3 {
  name: string;
  type: PromptType;
  tags: string[];
  latestVersion: number;
  latestVersionCreatedAt: string;
  productionVersion: number | null;
  productionVersionCreatedAt: string | null;
}

type V3Condition = { type: string; column: string; operator: string; value?: unknown; key?: string };
type V3Version = { id: string; name: string; type: string; version: number; labels: string[]; tags: string[]; config: Record<string, unknown>; createdAt: string; updatedAt: string };

function likeMatch(hay: string, pattern: string, mode: "contains" | "starts" | "ends"): boolean {
  // `%` / `_` are SQL wildcards, backslash escapes them, as in Langfuse.
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) { re += pattern[++i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); continue; }
    re += ch === "%" ? ".*" : ch === "_" ? "." : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  const src = mode === "starts" ? `^${re}` : mode === "ends" ? `${re}$` : re;
  return new RegExp(src, "is").test(hay);
}

function stringOp(actual: string | undefined, op: string, value: unknown): boolean {
  const v = typeof value === "string" ? value : "";
  const a = actual ?? "";
  switch (op) {
    case "=": return a === v;
    case "contains": return likeMatch(a, v, "contains");
    case "does not contain": return !likeMatch(a, v, "contains");
    case "starts with": return likeMatch(a, v, "starts");
    case "ends with": return likeMatch(a, v, "ends");
    case "is not empty": return a !== "";
    default: throw new ValidationError(`unsupported string operator "${op}"`);
  }
}

function matchCondition(v: V3Version, c: V3Condition): boolean {
  const list = (x: unknown) => {
    if (!Array.isArray(x) || x.length === 0 || x.some((i) => typeof i !== "string")) {
      throw new ValidationError(`filter on ${c.column}: value must be a non-empty string array`);
    }
    return x as string[];
  };
  switch (c.type) {
    case "string": {
      if (!["id", "name", "type"].includes(c.column)) throw new ValidationError(`string filter: unknown column "${c.column}"`);
      return stringOp(v[c.column as "id" | "name" | "type"], c.operator, c.value);
    }
    case "stringOptions": {
      if (!["id", "name", "type"].includes(c.column)) throw new ValidationError(`stringOptions filter: unknown column "${c.column}"`);
      const has = list(c.value).includes(v[c.column as "id" | "name" | "type"]);
      if (c.operator === "any of") return has;
      if (c.operator === "none of") return !has;
      throw new ValidationError(`unsupported stringOptions operator "${c.operator}"`);
    }
    case "number": {
      if (c.column !== "version") throw new ValidationError(`number filter: unknown column "${c.column}"`);
      const x = Number(c.value);
      if (!Number.isFinite(x)) throw new ValidationError("number filter: value must be a number");
      switch (c.operator) {
        case "=": return v.version === x;
        case ">": return v.version > x;
        case "<": return v.version < x;
        case ">=": return v.version >= x;
        case "<=": return v.version <= x;
        default: throw new ValidationError(`unsupported number operator "${c.operator}"`);
      }
    }
    case "datetime": {
      if (c.column !== "createdAt" && c.column !== "updatedAt") throw new ValidationError(`datetime filter: unknown column "${c.column}"`);
      const t = Date.parse(String(c.value));
      if (Number.isNaN(t)) throw new ValidationError("datetime filter: value must be an ISO 8601 timestamp");
      const a = Date.parse(v[c.column]);
      switch (c.operator) {
        case ">": return a > t;
        case "<": return a < t;
        case ">=": return a >= t;
        case "<=": return a <= t;
        default: throw new ValidationError(`unsupported datetime operator "${c.operator}"`);
      }
    }
    case "arrayOptions": {
      if (c.column !== "labels" && c.column !== "tags") throw new ValidationError(`arrayOptions filter: unknown column "${c.column}"`);
      const want = list(c.value);
      const have = new Set(v[c.column]);
      if (c.operator === "any of") return want.some((w) => have.has(w));
      if (c.operator === "all of") return want.every((w) => have.has(w));
      if (c.operator === "none of") return !want.some((w) => have.has(w));
      throw new ValidationError(`unsupported arrayOptions operator "${c.operator}"`);
    }
    case "stringObject": {
      if (c.column !== "config" || typeof c.key !== "string") throw new ValidationError('stringObject filter needs column "config" and a key');
      const raw = v.config[c.key];
      const set = raw !== undefined && raw !== null;
      const val = !set ? undefined : typeof raw === "string" ? raw : JSON.stringify(raw);
      if (c.operator === "is set" || (c.value === "" && c.operator !== "is not set" && c.operator !== "=")) return set;
      if (c.operator === "is not set") return !set;
      return set && stringOp(val, c.operator, c.value);
    }
    default:
      throw new ValidationError(`unsupported filter type "${c.type}"`);
  }
}

/**
 * Langfuse's `GET /api/public/v3/prompts`: one row per prompt with its latest
 * and production version. Filters select prompts with at least one matching
 * version. Cursor pagination over prompts ordered by latest version creation
 * time, newest first.
 */
export async function listPromptsV3(
  env: Env,
  projectId: string,
  q: { name?: string; label?: string; tag?: string; version?: number; fromUpdatedAt?: string; toUpdatedAt?: string; filter?: string; cursor?: string; limit?: number },
): Promise<{ data: PromptMetaV3[]; meta: { limit: number; cursor?: string } }> {
  const limit = Math.min(100, Math.max(1, q.limit ?? 10));
  let conditions: V3Condition[] = [];
  if (q.filter !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(q.filter); } catch { throw new ValidationError("filter must be a JSON array"); }
    if (!Array.isArray(parsed)) throw new ValidationError("filter must be a JSON array");
    for (const c of parsed) {
      if (!c || typeof c !== "object" || typeof c.type !== "string" || typeof c.column !== "string" || typeof c.operator !== "string") {
        throw new ValidationError("each filter condition needs type, column, operator and value");
      }
    }
    conditions = parsed as V3Condition[];
  } else {
    if (q.name) conditions.push({ type: "string", column: "name", operator: "=", value: q.name });
    if (q.label) conditions.push({ type: "arrayOptions", column: "labels", operator: "any of", value: [q.label] });
    if (q.tag) conditions.push({ type: "arrayOptions", column: "tags", operator: "any of", value: [q.tag] });
    if (q.version !== undefined) conditions.push({ type: "number", column: "version", operator: "=", value: q.version });
    if (q.fromUpdatedAt) conditions.push({ type: "datetime", column: "updatedAt", operator: ">=", value: q.fromUpdatedAt });
    if (q.toUpdatedAt) conditions.push({ type: "datetime", column: "updatedAt", operator: "<", value: q.toUpdatedAt });
  }
  let offset = 0;
  if (q.cursor) {
    try { offset = Number(JSON.parse(atob(q.cursor)).o); } catch { offset = NaN; }
    if (!Number.isInteger(offset) || offset < 0) throw new ValidationError("invalid cursor");
  }

  const [rows, labelRows, tagRows] = await Promise.all([
    env.DB.prepare("SELECT id, name, version, type, config, created_at, updated_at FROM prompts WHERE project_id = ?").bind(projectId).all<Row>(),
    env.DB.prepare("SELECT name, label, version FROM prompt_labels WHERE project_id = ?").bind(projectId).all<{ name: string; label: string; version: number }>(),
    env.DB.prepare("SELECT name, tags FROM prompt_tags WHERE project_id = ?").bind(projectId).all<{ name: string; tags: string }>(),
  ]);
  const labels = new Map<string, string[]>();
  for (const l of labelRows.results) {
    const k = `${l.name}\u0000${Number(l.version)}`;
    labels.set(k, [...(labels.get(k) ?? []), l.label]);
  }
  const tags = new Map(tagRows.results.map((t) => [t.name, parseJson<string[]>(t.tags, [])]));
  const byName = new Map<string, V3Version[]>();
  for (const r of rows.results) {
    const name = String(r.name);
    const version = Number(r.version);
    const v: V3Version = {
      id: String(r.id), name, type: String(r.type), version,
      labels: labels.get(`${name}\u0000${version}`) ?? [], tags: tags.get(name) ?? [],
      config: parseJson<Record<string, unknown>>(r.config, {}),
      createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    };
    byName.set(name, [...(byName.get(name) ?? []), v]);
  }
  const all: PromptMetaV3[] = [];
  for (const [name, versions] of byName) {
    const latest = versions.reduce((a, b) => (b.version > a.version ? b : a));
    latest.labels = [...new Set([...latest.labels, LATEST])];
    if (conditions.length && !versions.some((v) => conditions.every((c) => matchCondition(v, c)))) continue;
    const prod = versions.find((v) => v.labels.includes(PRODUCTION));
    all.push({
      name, type: latest.type as PromptType, tags: tags.get(name) ?? [],
      latestVersion: latest.version, latestVersionCreatedAt: latest.createdAt,
      productionVersion: prod?.version ?? null, productionVersionCreatedAt: prod?.createdAt ?? null,
    });
  }
  all.sort((a, b) => b.latestVersionCreatedAt.localeCompare(a.latestVersionCreatedAt) || a.name.localeCompare(b.name));
  const data = all.slice(offset, offset + limit);
  const next = offset + limit < all.length ? btoa(JSON.stringify({ o: offset + limit })) : undefined;
  return { data, meta: { limit, ...(next ? { cursor: next } : {}) } };
}
