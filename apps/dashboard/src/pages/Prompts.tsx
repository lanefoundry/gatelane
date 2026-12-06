import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, Pill, buttonStyle, card, fmtInt, fmtMs, fmtScore, fmtTime, fmtUsd, inputStyle, sectionTitle } from "../components/format";
import { diffLines } from "../components/diff";
import {
  createPromptVersion, getPromptMetrics, getPromptVersions, getPrompts, getResolvedPrompt, updatePromptLabels,
  type PromptChatMessage, type PromptMeta, type PromptVersion, type PromptVersionMetrics,
} from "../lib/api";

const mono = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 13 } as const;
const promptHref = (name: string) => `#prompt/${encodeURIComponent(name)}`;

/** Editable text form of a prompt body: text as-is, chat as pretty JSON. */
const bodyText = (p: PromptVersion["prompt"]) => (typeof p === "string" ? p : JSON.stringify(p, null, 2));
/** Readable form for viewing and diffs: chat messages as role blocks. */
const readableText = (p: PromptVersion["prompt"]) =>
  typeof p === "string"
    ? p
    : p.map((m) => ("role" in m ? `[${m.role}]\n${m.content}` : `[placeholder: ${m.name}]`)).join("\n\n");
const configText = (c: unknown) => (c && typeof c === "object" && Object.keys(c).length ? JSON.stringify(c, null, 2) : "");

function parseBody(type: "text" | "chat", raw: string): string | PromptChatMessage[] {
  if (type === "text") return raw;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("chat prompt must be a JSON array of messages");
  return parsed as PromptChatMessage[];
}

function labelTone(label: string): "blue" | "amber" | "gray" {
  return label === "production" ? "blue" : label === "latest" ? "gray" : "amber";
}

const CHAT_TEMPLATE = JSON.stringify([
  { role: "system", content: "You are a support agent for {{product}}." },
  { type: "placeholder", name: "history" },
], null, 2);

/** Create a new prompt, or a new version of an existing one when `base` is given. */
function PromptEditor({ base, onDone }: { base?: PromptVersion; onDone?: (v: PromptVersion) => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(base?.name ?? "");
  const [type, setType] = useState<"text" | "chat">(base?.type ?? "text");
  const [body, setBody] = useState(base ? bodyText(base.prompt) : "");
  const [config, setConfig] = useState(base ? configText(base.config) : "");
  const [commitMessage, setCommitMessage] = useState("");
  const [production, setProduction] = useState(!base);
  const [parseError, setParseError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () => {
      let prompt: string | PromptChatMessage[];
      let cfg: unknown;
      try {
        prompt = parseBody(type, body);
        cfg = config.trim() ? JSON.parse(config) : {};
      } catch (e) {
        setParseError(e instanceof Error ? e.message : String(e));
        throw e;
      }
      setParseError(null);
      return createPromptVersion({
        name: name.trim(), type, prompt, config: cfg,
        ...(production ? { labels: ["production"] } : {}),
        ...(commitMessage.trim() ? { commitMessage: commitMessage.trim() } : {}),
      });
    },
    onSuccess: (v) => {
      void queryClient.invalidateQueries({ queryKey: ["prompts"] });
      void queryClient.invalidateQueries({ queryKey: ["prompt-versions", v.name] });
      setCommitMessage("");
      onDone?.(v);
    },
  });

  const variables = useMemo(() => [...new Set([...body.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]))], [body]);
  const valid = name.trim() !== "" && body.trim() !== "";

  return (
    <form style={{ display: "flex", flexDirection: "column", gap: 8 }} onSubmit={(e) => { e.preventDefault(); if (valid) save.mutate(); }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input aria-label="Prompt name" placeholder="name, e.g. support/answer" value={name} disabled={!!base}
          onChange={(e) => setName(e.target.value)} style={{ ...inputStyle, width: 240 }} />
        <select aria-label="Prompt type" value={type} disabled={!!base} style={inputStyle}
          onChange={(e) => { const t = e.target.value as "text" | "chat"; setType(t); if (!body.trim() && t === "chat") setBody(CHAT_TEMPLATE); }}>
          <option value="text">text</option>
          <option value="chat">chat (JSON messages)</option>
        </select>
        <input aria-label="Commit message" placeholder="commit message (optional)" value={commitMessage}
          onChange={(e) => setCommitMessage(e.target.value)} style={{ ...inputStyle, flex: 1, minWidth: 180 }} />
      </div>
      <textarea aria-label="Prompt content" rows={type === "chat" ? 10 : 6} value={body} onChange={(e) => setBody(e.target.value)}
        placeholder={type === "text" ? "Answer {{question}} for {{customer}}…" : CHAT_TEMPLATE} style={{ ...inputStyle, ...mono }} />
      <textarea aria-label="Config JSON" rows={3} value={config} onChange={(e) => setConfig(e.target.value)}
        placeholder='config JSON (optional), e.g. {"model": "gpt-4o", "temperature": 0.2}' style={{ ...inputStyle, ...mono }} />
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}>
        <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input type="checkbox" checked={production} onChange={(e) => setProduction(e.target.checked)} />
          Set the production label
        </label>
        <span style={{ color: "#6b7280" }}>Variables: {variables.length ? variables.map((v) => `{{${v}}}`).join(" ") : "none"}</span>
        <button type="submit" style={{ ...buttonStyle, opacity: valid ? 1 : 0.5 }} disabled={!valid || save.isPending}>
          {base ? "Save as new version" : "Create prompt"}
        </button>
        {(parseError || save.error) && <span style={{ color: "#dc2626" }}>{parseError ?? String(save.error)}</span>}
      </div>
    </form>
  );
}

export function PromptsPage() {
  const { data, isLoading, error } = useQuery({ queryKey: ["prompts"], queryFn: getPrompts });
  const [creating, setCreating] = useState(false);
  return (
    <Layout current="#prompts">
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8 }}>
        <h1 style={{ fontSize: 24, fontWeight: 700 }}>Prompts</h1>
        <button type="button" style={buttonStyle} onClick={() => setCreating(!creating)}>{creating ? "Cancel" : "New prompt"}</button>
      </div>
      <p style={{ color: "#6b7280", fontSize: 13, marginBottom: 16 }}>
        Versioned prompts with deployment labels. Fetch with the Langfuse SDK (<code>langfuse.prompt.get(name)</code>) pointed at this worker,
        or <code>GET /v1/prompts/:name?label=production</code>.
      </p>
      {creating && (
        <div style={{ ...card, marginBottom: 16 }}>
          <PromptEditor onDone={(v) => { setCreating(false); window.location.hash = promptHref(v.name); }} />
        </div>
      )}
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<PromptMeta>
          columns={[
            { key: "name", label: "Name", render: (r) => <a href={promptHref(r.name)} style={{ color: "#2563eb", fontWeight: 600 }}>{r.name}</a> },
            { key: "type", label: "Type" },
            { key: "versions", label: "Versions", render: (r) => r.versions.length },
            { key: "labels", label: "Labels", render: (r) => r.labels.map((l) => <Pill key={l} tone={labelTone(l)}>{l}</Pill>) },
            { key: "tags", label: "Tags", render: (r) => r.tags.join(", ") },
            { key: "lastUpdatedAt", label: "Updated", render: (r) => fmtTime(r.lastUpdatedAt) },
          ]}
          rows={data.data}
          emptyMessage="No prompts yet."
        />
      )}
    </Layout>
  );
}

function LabelEditor({ version }: { version: PromptVersion }) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState("");
  const update = useMutation({
    mutationFn: (body: { newLabels?: string[]; removeLabels?: string[] }) => updatePromptLabels(version.name, version.version, body),
    onSuccess: () => {
      setLabel("");
      void queryClient.invalidateQueries({ queryKey: ["prompt-versions", version.name] });
      void queryClient.invalidateQueries({ queryKey: ["prompts"] });
    },
  });
  const isProduction = version.labels.includes("production");
  return (
    <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
      {version.labels.map((l) => (
        <span key={l} style={{ display: "inline-flex", alignItems: "center" }}>
          <Pill tone={labelTone(l)}>{l}</Pill>
          {l !== "latest" && (
            <button type="button" aria-label={`Remove label ${l}`} onClick={() => update.mutate({ removeLabels: [l] })}
              style={{ border: "none", background: "none", color: "#9ca3af", cursor: "pointer", marginLeft: -4 }}>×</button>
          )}
        </span>
      ))}
      {!isProduction && (
        <button type="button" style={{ ...buttonStyle, padding: "2px 10px" }} disabled={update.isPending}
          onClick={() => update.mutate({ newLabels: ["production"] })}>
          Promote to production
        </button>
      )}
      <form style={{ display: "flex", gap: 4 }} onSubmit={(e) => { e.preventDefault(); if (label.trim()) update.mutate({ newLabels: [label.trim()] }); }}>
        <input aria-label="New label" placeholder="label, e.g. staging" value={label} onChange={(e) => setLabel(e.target.value)} style={{ ...inputStyle, width: 140 }} />
        <button type="submit" style={{ ...inputStyle, cursor: "pointer" }} disabled={!label.trim() || update.isPending}>Add label</button>
      </form>
      {update.error && <span style={{ color: "#dc2626", fontSize: 12 }}>{String(update.error)}</span>}
    </div>
  );
}

function Diff({ before, after }: { before: PromptVersion; after: PromptVersion }) {
  const text = (v: PromptVersion) => `${readableText(v.prompt)}\n\n# config\n${JSON.stringify(v.config ?? {}, null, 2)}`;
  const lines = diffLines(text(before), text(after));
  const changed = lines.some((l) => l.kind !== "same");
  return (
    <div style={{ ...mono, border: "1px solid #e5e7eb", borderRadius: 6, overflow: "auto", maxHeight: 420 }}>
      {!changed && <div style={{ padding: 8, color: "#6b7280" }}>No differences.</div>}
      {changed && lines.map((l, i) => (
        <div key={i} style={{
          whiteSpace: "pre-wrap", padding: "0 8px",
          background: l.kind === "add" ? "#ecfdf5" : l.kind === "del" ? "#fef2f2" : "transparent",
          color: l.kind === "add" ? "#065f46" : l.kind === "del" ? "#991b1b" : "#374151",
        }}>
          {l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  "}{l.text || " "}
        </div>
      ))}
    </div>
  );
}

function PromptBody({ prompt }: { prompt: PromptVersion["prompt"] }) {
  if (typeof prompt === "string") return <pre style={{ ...mono, whiteSpace: "pre-wrap", margin: 0 }}>{prompt}</pre>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {prompt.map((m, i) => (
        <div key={i} style={{ border: "1px solid #e5e7eb", borderRadius: 6, padding: "6px 10px" }}>
          {"role" in m ? (<>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#6b7280", textTransform: "uppercase", marginBottom: 2 }}>{m.role}</div>
            <pre style={{ ...mono, whiteSpace: "pre-wrap", margin: 0 }}>{m.content}</pre>
          </>) : (
            <div style={{ fontSize: 12, color: "#6b7280" }}>placeholder: <code>{m.name}</code> (messages inserted at compile time)</div>
          )}
        </div>
      ))}
    </div>
  );
}

function VersionPanel({ version, versions, onCreated }: {
  version: PromptVersion; versions: PromptVersion[]; onCreated: (v: PromptVersion) => void;
}) {
  const [mode, setMode] = useState<"view" | "resolved" | "edit" | "diff">("view");
  const others = versions.filter((v) => v.version !== version.version);
  const [compareTo, setCompareTo] = useState<number | null>(others[0]?.version ?? null);
  const hasRefs = bodyText(version.prompt).includes("@@@langfusePrompt:");
  const resolved = useQuery({
    queryKey: ["prompt-resolved", version.name, version.version],
    queryFn: () => getResolvedPrompt(version.name, version.version),
    enabled: mode === "resolved",
  });
  const other = versions.find((v) => v.version === compareTo);
  const tab = (m: typeof mode, label: string) => (
    <button type="button" onClick={() => setMode(m)} style={{
      ...inputStyle, cursor: "pointer", fontWeight: mode === m ? 700 : 400, background: mode === m ? "#eff6ff" : "#fff",
    }}>{label}</button>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={card}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 8 }}>
          <span style={{ fontSize: 18, fontWeight: 700 }}>Version {version.version}</span>
          <span style={{ color: "#6b7280", fontSize: 13 }}>{fmtTime(version.createdAt)}{version.commitMessage ? ` — ${version.commitMessage}` : ""}</span>
        </div>
        <LabelEditor version={version} />
      </div>
      <div style={card}>
        <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
          {tab("view", "Prompt")}
          {hasRefs && tab("resolved", "Resolved")}
          {tab("edit", "New version from this")}
          {others.length > 0 && tab("diff", "Compare")}
          <a href={`#playground?prompt=${encodeURIComponent(version.name)}&version=${version.version}`}
            style={{ ...inputStyle, textDecoration: "none", color: "#2563eb" }}>Open in playground</a>
          {mode === "diff" && (
            <select aria-label="Compare with version" value={compareTo ?? ""} onChange={(e) => setCompareTo(Number(e.target.value))} style={inputStyle}>
              {others.map((v) => <option key={v.version} value={v.version}>v{v.version}{v.labels.length ? ` (${v.labels.join(", ")})` : ""}</option>)}
            </select>
          )}
        </div>
        {mode === "view" && (<>
          <PromptBody prompt={version.prompt} />
          {configText(version.config) && (<>
            <div style={{ ...sectionTitle, marginTop: 12 }}>Config</div>
            <pre style={{ ...mono, whiteSpace: "pre-wrap", margin: 0 }}>{configText(version.config)}</pre>
          </>)}
        </>)}
        {mode === "resolved" && (
          <>
            <PageState isLoading={resolved.isLoading} error={resolved.error} />
            {resolved.data && <PromptBody prompt={resolved.data.prompt} />}
          </>
        )}
        {mode === "edit" && <PromptEditor key={version.version} base={version} onDone={(v) => { setMode("view"); onCreated(v); }} />}
        {mode === "diff" && other && (
          <>
            <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 6 }}>
              Changes from v{Math.min(other.version, version.version)} to v{Math.max(other.version, version.version)}
            </div>
            <Diff before={other.version < version.version ? other : version} after={other.version < version.version ? version : other} />
          </>
        )}
      </div>
    </div>
  );
}

function MetricsTable({ name }: { name: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["prompt-metrics", name], queryFn: () => getPromptMetrics(name) });
  return (
    <div style={{ ...card, marginTop: 16 }}>
      <div style={sectionTitle}>Usage by version</div>
      <p style={{ fontSize: 12, color: "#6b7280", marginBottom: 8 }}>From generations linked to this prompt (Langfuse SDK prompt linking, or <code>promptName</code> / <code>promptVersion</code> on ingestion).</p>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<PromptVersionMetrics>
          columns={[
            { key: "version", label: "Version", render: (r) => `v${r.version}` },
            { key: "generations", label: "Generations", render: (r) => fmtInt(r.generations) },
            { key: "medianLatencyMs", label: "Median latency", render: (r) => fmtMs(r.medianLatencyMs) },
            { key: "tokensIn", label: "Tokens in → out", render: (r) => `${fmtInt(r.tokensIn)} → ${fmtInt(r.tokensOut)}` },
            { key: "costUsd", label: "Cost", render: (r) => fmtUsd(r.costUsd) },
            { key: "scores", label: "Median scores", render: (r) => r.scores.map((s) => `${s.name} ${fmtScore(s.median)} (n=${s.count})`).join(" · ") || "—" },
            { key: "lastSeen", label: "Last used", render: (r) => fmtTime(r.lastSeen) },
          ]}
          rows={data.metrics}
          emptyMessage="No linked generations yet."
        />
      )}
    </div>
  );
}

export function PromptDetailPage({ name }: { name: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["prompt-versions", name], queryFn: () => getPromptVersions(name) });
  const [selected, setSelected] = useState<number | null>(null);
  const versions = data?.versions ?? [];
  const current = versions.find((v) => v.version === selected) ?? versions.find((v) => v.labels.includes("production")) ?? versions[0];

  return (
    <Layout current="#prompts">
      <a href="#prompts" style={{ color: "#2563eb", fontSize: 13 }}>← Prompts</a>
      <h1 style={{ fontSize: 24, fontWeight: 700, margin: "8px 0 4px" }}>{name}</h1>
      {current && (
        <div style={{ color: "#6b7280", fontSize: 13, marginBottom: 16 }}>
          {current.type} prompt · {versions.length} version{versions.length === 1 ? "" : "s"}{current.tags.length ? ` · tags: ${current.tags.join(", ")}` : ""}
        </div>
      )}
      <PageState isLoading={isLoading} error={error} />
      {current && (
        <div style={{ display: "grid", gridTemplateColumns: "280px minmax(0, 1fr)", gap: 16, alignItems: "start" }}>
          <div style={{ ...card, padding: 0 }}>
            {versions.map((v) => (
              <button key={v.version} type="button" onClick={() => setSelected(v.version)} style={{
                display: "block", width: "100%", textAlign: "left", border: "none", borderBottom: "1px solid #f3f4f6",
                padding: "10px 12px", cursor: "pointer", background: v.version === current.version ? "#eff6ff" : "#fff",
              }}>
                <div style={{ fontWeight: 600, fontSize: 14 }}>v{v.version} {v.labels.map((l) => <Pill key={l} tone={labelTone(l)}>{l}</Pill>)}</div>
                <div style={{ color: "#6b7280", fontSize: 12, marginTop: 2 }}>{v.commitMessage ?? fmtTime(v.createdAt)}</div>
              </button>
            ))}
          </div>
          <VersionPanel key={current.version} version={current} versions={versions} onCreated={(v) => setSelected(v.version)} />
        </div>
      )}
      <MetricsTable name={name} />
    </Layout>
  );
}
