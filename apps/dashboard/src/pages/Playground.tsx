import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { PageState, buttonStyle, card, fmtInt, fmtMs, fmtUsd, inputStyle, sectionTitle } from "../components/format";
import {
  createPromptVersion, deleteLlmConnection, getLlmConnections, getPlaygroundConfig, getRawPrompt, getTrace, runPlayground, streamPlayground,
  upsertLlmConnection, type PlaygroundConnection, type PlaygroundMessage, type PlaygroundResult, type PlaygroundRunBody, type PromptChatMessage,
} from "../lib/api";

const mono = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 13 } as const;

interface Variant {
  id: number;
  messages: PlaygroundMessage[];
  provider: string;
  model: string;
  temperature: string;
  maxTokens: string;
  tools: string;
  toolChoice: string;
  schema: string;
}

interface Source {
  label: string;
  promptName?: string;
  promptVersion?: number;
  promptType?: "text" | "chat";
}

interface RunOptions { stream: boolean; trace: boolean }

let nextId = 1;
const newVariant = (v: Partial<Variant> = {}): Variant => ({
  id: nextId++,
  messages: v.messages ?? [{ role: "system", content: "You are a helpful assistant." }, { role: "user", content: "{{question}}" }],
  provider: v.provider ?? "",
  model: v.model ?? "",
  temperature: v.temperature ?? "",
  maxTokens: v.maxTokens ?? "",
  tools: v.tools ?? "",
  toolChoice: v.toolChoice ?? "",
  schema: v.schema ?? "",
});

const TOOLS_EXAMPLE = '[{"name": "get_weather", "description": "Current weather", "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}]';

/** Messages from a prompt version, or from a generation's stored input. */
function toMessages(input: unknown): PlaygroundMessage[] {
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (Array.isArray(input)) {
    const out: PlaygroundMessage[] = [];
    for (const m of input as Array<Record<string, unknown>>) {
      if (m?.type === "placeholder" && typeof m.name === "string") out.push({ type: "placeholder", name: m.name });
      else if (m && typeof m.role === "string") {
        const content = typeof m.content === "string" ? m.content : m.content == null ? "" : JSON.stringify(m.content);
        if (m.role === "tool" && typeof m.toolCallId === "string") out.push({ role: "tool", toolCallId: m.toolCallId, content });
        else {
          const role = m.role === "system" || m.role === "assistant" ? m.role : "user";
          const toolCalls = Array.isArray(m.toolCalls) ? (m.toolCalls as { id: string; name: string; arguments: string }[]) : undefined;
          out.push({ role, content, ...(toolCalls?.length ? { toolCalls } : {}) });
        }
      }
    }
    if (out.length) return out;
  }
  return [{ role: "user", content: input == null ? "" : JSON.stringify(input, null, 2) }];
}

function paramsFrom(config: unknown): Pick<Variant, "model" | "temperature" | "maxTokens"> {
  const c = (config && typeof config === "object" ? config : {}) as Record<string, unknown>;
  const maxTokens = c.max_tokens ?? c.maxTokens;
  return {
    model: typeof c.model === "string" ? c.model : "",
    temperature: c.temperature != null ? String(c.temperature) : "",
    maxTokens: maxTokens != null ? String(maxTokens) : "",
  };
}

function collect(variants: Variant[]) {
  const vars = new Set<string>();
  const holders = new Set<string>();
  for (const v of variants) {
    for (const m of v.messages) {
      if (!("role" in m)) holders.add(m.name);
      else for (const x of m.content.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) vars.add(x[1]!);
    }
  }
  return { vars: [...vars], holders: [...holders] };
}

function MessageEditor({ messages, onChange }: { messages: PlaygroundMessage[]; onChange: (m: PlaygroundMessage[]) => void }) {
  const set = (i: number, m: PlaygroundMessage) => onChange(messages.map((x, j) => (j === i ? m : x)));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {messages.map((m, i) => (
        <div key={i} style={{ border: "1px solid #e5e7eb", borderRadius: 6, padding: 6 }}>
          <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 4 }}>
            {!("role" in m) ? (
              <>
                <span style={{ fontSize: 12, color: "#6b7280" }}>placeholder</span>
                <input aria-label="Placeholder name" value={m.name} onChange={(e) => set(i, { type: "placeholder", name: e.target.value })}
                  style={{ ...inputStyle, padding: "2px 6px", width: 140 }} />
              </>
            ) : (
              <>
                <select aria-label="Role" value={m.role}
                  onChange={(e) => {
                    const role = e.target.value as "system" | "user" | "assistant" | "tool";
                    set(i, role === "tool" ? { role, content: m.content, toolCallId: "toolCallId" in m ? m.toolCallId : "" } : { role, content: m.content });
                  }}
                  style={{ ...inputStyle, padding: "2px 6px" }}>
                  <option value="system">system</option><option value="user">user</option><option value="assistant">assistant</option><option value="tool">tool</option>
                </select>
                {m.role === "tool" && (
                  <input aria-label="Tool call id" placeholder="tool call id" value={m.toolCallId}
                    onChange={(e) => set(i, { ...m, toolCallId: e.target.value })} style={{ ...inputStyle, padding: "2px 6px", width: 140 }} />
                )}
              </>
            )}
            <button type="button" aria-label="Remove message" onClick={() => onChange(messages.filter((_, j) => j !== i))}
              style={{ marginLeft: "auto", border: "none", background: "none", color: "#9ca3af", cursor: "pointer" }}>×</button>
          </div>
          {"role" in m && m.role === "assistant" && m.toolCalls?.length ? (
            <div style={{ ...mono, fontSize: 12, color: "#6b7280", marginBottom: 4 }}>
              {m.toolCalls.map((t) => <div key={t.id}>→ {t.name}({t.arguments}) <span style={{ color: "#9ca3af" }}>{t.id}</span></div>)}
            </div>
          ) : null}
          {"role" in m && (
            <textarea aria-label={`${m.role} message`} rows={Math.min(10, Math.max(2, m.content.split("\n").length))} value={m.content}
              onChange={(e) => set(i, { ...m, content: e.target.value })} style={{ ...inputStyle, ...mono, width: "100%", boxSizing: "border-box" }} />
          )}
        </div>
      ))}
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" style={{ ...inputStyle, cursor: "pointer" }}
          onClick={() => {
            const last = messages.at(-1);
            onChange([...messages, { role: last && "role" in last && (last.role === "user" || last.role === "tool") ? "assistant" : "user", content: "" }]);
          }}>
          + Message
        </button>
        <button type="button" style={{ ...inputStyle, cursor: "pointer" }} onClick={() => onChange([...messages, { type: "placeholder", name: "history" }])}>
          + Placeholder
        </button>
      </div>
    </div>
  );
}

function SaveAsPrompt({ variant, source }: { variant: Variant; source: Source | null }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(source?.promptName ?? "");
  const [production, setProduction] = useState(false);
  const single = variant.messages.length === 1 && "role" in variant.messages[0]! && variant.messages[0]!.role === "user";
  const asText = source?.promptType === "text" && single;
  const save = useMutation({
    mutationFn: () => createPromptVersion({
      name: name.trim(),
      type: asText ? "text" : "chat",
      // Tool turns are run-time state, not part of a prompt template.
      prompt: asText
        ? (variant.messages[0] as { content: string }).content
        : (variant.messages
          .filter((m) => !("role" in m) || m.role !== "tool")
          .map((m) => ("role" in m ? { role: m.role, content: m.content } : m)) as PromptChatMessage[]),
      config: {
        ...(variant.model ? { model: variant.model } : {}),
        ...(variant.temperature !== "" ? { temperature: Number(variant.temperature) } : {}),
        ...(variant.maxTokens !== "" ? { max_tokens: Number(variant.maxTokens) } : {}),
      },
      ...(production ? { labels: ["production"] } : {}),
      commitMessage: "from playground",
    }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["prompts"] }),
  });
  return (
    <form style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", fontSize: 12 }}
      onSubmit={(e) => { e.preventDefault(); if (name.trim()) save.mutate(); }}>
      <input aria-label="Save as prompt name" placeholder="prompt name" value={name} onChange={(e) => setName(e.target.value)}
        style={{ ...inputStyle, padding: "2px 6px", width: 150 }} />
      <label style={{ display: "flex", gap: 4, alignItems: "center" }}>
        <input type="checkbox" checked={production} onChange={(e) => setProduction(e.target.checked)} />production
      </label>
      <button type="submit" style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px" }} disabled={!name.trim() || save.isPending}>Save as prompt</button>
      {save.data && <a href={`#prompt/${encodeURIComponent(save.data.name)}`} style={{ color: "#166534" }}>saved v{save.data.version}</a>}
      {save.error && <span style={{ color: "#dc2626" }}>{String(save.error)}</span>}
    </form>
  );
}

const outputBox = { ...mono, whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0, background: "#f9fafb", padding: 8, borderRadius: 6 } as const;

function Output({ result, error, pending, live, onContinue }: {
  result?: PlaygroundResult; error: unknown; pending: boolean; live: string; onContinue: (r: PlaygroundResult) => void;
}) {
  if (pending) return <pre style={outputBox}>{live || "Running…"}</pre>;
  if (error) return <div style={{ color: "#dc2626", fontSize: 13, whiteSpace: "pre-wrap" }}>{String(error)}</div>;
  if (!result) return <div style={{ color: "#9ca3af", fontSize: 13 }}>Output appears here.</div>;
  return (
    <div>
      {(result.output || result.toolCalls.length === 0) && <pre style={outputBox}>{result.output || "(empty)"}</pre>}
      {result.toolCalls.length > 0 && (
        <div style={{ ...outputBox, marginTop: 6 }}>
          {result.toolCalls.map((t) => <div key={t.id}>→ {t.name}({t.arguments})</div>)}
          <button type="button" style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px", marginTop: 6 }} onClick={() => onContinue(result)}>
            Add tool results and continue
          </button>
        </div>
      )}
      <div style={{ fontSize: 12, color: "#6b7280", marginTop: 6 }}>
        {result.model ?? result.provider} · {fmtMs(result.latencyMs)}
        {result.timeToFirstTokenMs != null ? ` (first token ${fmtMs(result.timeToFirstTokenMs)})` : ""} · {fmtInt(result.tokensIn)} → {fmtInt(result.tokensOut)} tokens
        {result.costUsd != null ? ` · ${fmtUsd(result.costUsd)}` : ""}{result.finishReason && result.finishReason !== "stop" ? ` · ${result.finishReason}` : ""}
        {result.traceId && <> · <a href={`#trace/${result.traceId}`}>trace</a></>}
      </div>
    </div>
  );
}

/** Parse the tools / schema editors; throws a readable error. */
function runBody(variant: Variant, inputs: { variables: Record<string, string>; placeholders: Record<string, unknown> }, source: Source | null, opts: RunOptions): PlaygroundRunBody {
  const json = (text: string, what: string): unknown => {
    try { return JSON.parse(text); } catch { throw new Error(`${what} is not valid JSON`); }
  };
  const tools = variant.tools.trim() ? json(variant.tools, "Tools") : undefined;
  if (tools !== undefined && !Array.isArray(tools)) throw new Error("Tools must be a JSON array");
  const choice = variant.toolChoice.trim();
  return {
    messages: variant.messages, ...inputs,
    ...(variant.provider ? { provider: variant.provider } : {}),
    ...(variant.model.trim() ? { model: variant.model.trim() } : {}),
    ...(variant.temperature !== "" ? { temperature: Number(variant.temperature) } : {}),
    ...(variant.maxTokens !== "" ? { maxTokens: Number(variant.maxTokens) } : {}),
    ...(tools ? { tools: tools as unknown[] } : {}),
    ...(choice ? { toolChoice: ["auto", "none", "required"].includes(choice) ? choice : { name: choice } } : {}),
    ...(variant.schema.trim() ? { responseFormat: { type: "json_schema", name: "response", schema: json(variant.schema, "Output schema") } } : {}),
    ...(opts.trace ? { trace: true } : {}),
    ...(source?.promptName && source.promptVersion ? { promptName: source.promptName, promptVersion: source.promptVersion } : {}),
  };
}

function VariantCard({ variant, index, canRemove, runSignal, inputs, source, opts, connections, onChange, onRemove, onDuplicate }: {
  variant: Variant; index: number; canRemove: boolean; runSignal: number; source: Source | null; opts: RunOptions; connections: PlaygroundConnection[];
  inputs: { variables: Record<string, string>; placeholders: Record<string, unknown> } | { error: string };
  onChange: (v: Variant) => void; onRemove: () => void; onDuplicate: () => void;
}) {
  const [live, setLive] = useState("");
  const run = useMutation({
    mutationFn: () => {
      if ("error" in inputs) throw new Error(inputs.error);
      const body = runBody(variant, inputs, source, opts);
      setLive("");
      return opts.stream ? streamPlayground(body, (t) => setLive((s) => s + t)) : runPlayground(body);
    },
  });
  const continueWith = (r: PlaygroundResult) => onChange({
    ...variant,
    messages: [
      ...variant.messages,
      { role: "assistant", content: r.output ?? "", toolCalls: r.toolCalls },
      ...r.toolCalls.map((t) => ({ role: "tool" as const, toolCallId: t.id, content: "" })),
    ],
  });
  const models = connections.find((c) => c.provider === variant.provider)?.models ?? [];
  const { mutate } = run;
  useEffect(() => {
    if (runSignal > 0) mutate();
  }, [runSignal, mutate]);
  const set = (k: "provider" | "model" | "temperature" | "maxTokens" | "tools" | "toolChoice" | "schema") =>
    (e: { target: { value: string } }) => onChange({ ...variant, [k]: e.target.value });

  return (
    <div style={{ ...card, display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ fontWeight: 700 }}>Variant {index + 1}</span>
        <button type="button" style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px", marginLeft: "auto" }} onClick={onDuplicate}>Duplicate</button>
        {canRemove && <button type="button" style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px" }} onClick={onRemove}>Remove</button>}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
        <select aria-label="LLM connection" value={variant.provider} onChange={set("provider")} style={inputStyle}>
          <option value="">worker default (env)</option>
          {connections.map((c) => <option key={c.id} value={c.provider}>{c.provider} · {c.adapter}</option>)}
        </select>
        <input aria-label="Model" placeholder="model" list={`models-${variant.id}`} value={variant.model} onChange={set("model")} style={inputStyle} />
        <datalist id={`models-${variant.id}`}>{models.map((m) => <option key={m} value={m} />)}</datalist>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
        <input aria-label="Temperature" placeholder="temperature" value={variant.temperature} onChange={set("temperature")} style={inputStyle} />
        <input aria-label="Max tokens" placeholder="max tokens" value={variant.maxTokens} onChange={set("maxTokens")} style={inputStyle} />
      </div>
      <MessageEditor messages={variant.messages} onChange={(messages) => onChange({ ...variant, messages })} />
      <details open={!!(variant.tools || variant.schema)}>
        <summary style={{ fontSize: 13, cursor: "pointer" }}>Tools and structured output</summary>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
          <textarea aria-label="Tools JSON" rows={3} placeholder={TOOLS_EXAMPLE} value={variant.tools} onChange={set("tools")} style={{ ...inputStyle, ...mono }} />
          <input aria-label="Tool choice" placeholder="tool choice: auto | none | required | tool name" value={variant.toolChoice} onChange={set("toolChoice")} style={inputStyle} />
          <textarea aria-label="Output JSON schema" rows={3} placeholder='output JSON schema, e.g. {"type": "object", "properties": {"answer": {"type": "string"}}}'
            value={variant.schema} onChange={set("schema")} style={{ ...inputStyle, ...mono }} />
        </div>
      </details>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" style={buttonStyle} disabled={run.isPending || variant.messages.length === 0} onClick={() => run.mutate()}>Run</button>
      </div>
      <Output result={run.data} error={run.error} pending={run.isPending} live={live} onContinue={continueWith} />
      <SaveAsPrompt variant={variant} source={source} />
    </div>
  );
}

function Connections() {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["llm-connections"], queryFn: getLlmConnections });
  const empty = { provider: "", adapter: "openai", secretKey: "", baseURL: "", customModels: "" };
  const [f, setF] = useState(empty);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["llm-connections"] });
    void qc.invalidateQueries({ queryKey: ["playground-config"] });
  };
  const save = useMutation({
    mutationFn: () => upsertLlmConnection({
      provider: f.provider.trim(), adapter: f.adapter, secretKey: f.secretKey.trim(),
      ...(f.baseURL.trim() ? { baseURL: f.baseURL.trim() } : {}),
      ...(f.customModels.trim() ? { customModels: f.customModels.split(",").map((m) => m.trim()).filter(Boolean) } : {}),
    }),
    onSuccess: () => { setF(empty); refresh(); },
  });
  const remove = useMutation({ mutationFn: deleteLlmConnection, onSuccess: refresh });
  const err = save.error ?? remove.error ?? error;
  return (
    <details style={{ ...card, marginBottom: 12 }}>
      <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 14 }}>LLM connections ({data?.data.length ?? 0})</summary>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
        {data?.data.map((c) => (
          <div key={c.id} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
            <strong>{c.provider}</strong> <span style={{ color: "#6b7280" }}>{c.adapter} · key {c.displaySecretKey}{c.baseURL ? ` · ${c.baseURL}` : ""}{c.customModels.length ? ` · ${c.customModels.join(", ")}` : ""}</span>
            <button type="button" style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px", marginLeft: "auto" }} onClick={() => remove.mutate(c.id)}>Delete</button>
          </div>
        ))}
        <form style={{ display: "flex", gap: 6, flexWrap: "wrap" }}
          onSubmit={(e) => { e.preventDefault(); if (f.provider.trim() && f.secretKey.trim()) save.mutate(); }}>
          <input aria-label="Connection name" placeholder="name, e.g. openai-prod" value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value })} style={inputStyle} />
          <select aria-label="Adapter" value={f.adapter} onChange={(e) => setF({ ...f, adapter: e.target.value })} style={inputStyle}>
            <option value="openai">openai (or compatible)</option><option value="anthropic">anthropic</option><option value="google-ai-studio">google-ai-studio</option>
          </select>
          <input aria-label="API key" type="password" placeholder="API key (stored encrypted)" value={f.secretKey} onChange={(e) => setF({ ...f, secretKey: e.target.value })} style={inputStyle} />
          <input aria-label="Base URL" placeholder="base URL (optional)" value={f.baseURL} onChange={(e) => setF({ ...f, baseURL: e.target.value })} style={inputStyle} />
          <input aria-label="Custom models" placeholder="custom models, comma separated" value={f.customModels} onChange={(e) => setF({ ...f, customModels: e.target.value })} style={inputStyle} />
          <button type="submit" style={buttonStyle} disabled={!f.provider.trim() || !f.secretKey.trim() || save.isPending}>Save connection</button>
        </form>
        {err && <span style={{ color: "#dc2626", fontSize: 13 }}>{String(err)}</span>}
      </div>
    </details>
  );
}

export function PlaygroundPage({ query }: { query: URLSearchParams }) {
  const config = useQuery({ queryKey: ["playground-config"], queryFn: getPlaygroundConfig });
  const promptName = query.get("prompt");
  const promptVersion = Number(query.get("version") ?? "");
  const traceId = query.get("trace");
  const observationId = query.get("observation");

  const [variants, setVariants] = useState<Variant[]>(() => [newVariant()]);
  const [source, setSource] = useState<Source | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [holderJson, setHolderJson] = useState<Record<string, string>>({});
  const [runSignal, setRunSignal] = useState(0);
  const [opts, setOpts] = useState<RunOptions>({ stream: true, trace: true });
  const connections = config.data?.connections ?? [];

  const loaded = useQuery({
    queryKey: ["playground-source", promptName, promptVersion, traceId, observationId],
    enabled: !!(promptName && promptVersion) || !!(traceId && observationId),
    queryFn: async () => {
      if (promptName && promptVersion) {
        const p = await getRawPrompt(promptName, promptVersion);
        return {
          source: { label: `${p.name} v${p.version}`, promptName: p.name, promptVersion: p.version, promptType: p.type } as Source,
          variant: newVariant({ messages: toMessages(p.prompt), ...paramsFrom(p.config) }),
        };
      }
      const t = await getTrace(traceId!);
      const o = t.observations.find((x) => x.id === observationId);
      if (!o) throw new Error(`observation ${observationId} not found in trace ${traceId}`);
      return {
        source: { label: `generation “${o.name ?? o.id}” in trace ${t.name ?? t.id}` } as Source,
        variant: newVariant({ messages: toMessages(o.input), ...paramsFrom({ ...(o.modelParameters as object ?? {}), model: o.model }) }),
      };
    },
  });
  useEffect(() => {
    if (loaded.data) {
      setVariants([loaded.data.variant]);
      setSource(loaded.data.source);
    }
  }, [loaded.data]);

  const { vars, holders } = useMemo(() => collect(variants), [variants]);
  const inputs = useMemo((): { variables: Record<string, string>; placeholders: Record<string, unknown> } | { error: string } => {
    const placeholders: Record<string, unknown> = {};
    for (const h of holders) {
      const raw = holderJson[h]?.trim();
      if (!raw) continue;
      try {
        placeholders[h] = JSON.parse(raw);
      } catch {
        return { error: `placeholder "${h}" is not valid JSON` };
      }
    }
    return { variables: Object.fromEntries(vars.map((v) => [v, values[v] ?? ""])), placeholders };
  }, [vars, holders, values, holderJson]);

  return (
    <Layout current="#playground">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 4 }}>Playground</h1>
      <p style={{ color: "#6b7280", fontSize: 13, marginBottom: 12 }}>
        Runs through an LLM connection, or the worker’s default
        {config.data ? ` (${config.data.provider}${config.data.defaultModel ? `, default model ${config.data.defaultModel}` : ""})` : ""}.
        {config.data && !config.data.configured && <span style={{ color: "#dc2626" }}> The default has no API key (GATELANE_JUDGE_API_KEY); add a connection below.</span>}
        {" "}Prompt references (<code>@@@langfusePrompt:…@@@</code>) are expanded at run time.
      </p>
      <Connections />
      {source && <p style={{ fontSize: 13, marginBottom: 12 }}>Loaded from {source.label}.</p>}
      <PageState isLoading={loaded.isLoading && loaded.fetchStatus !== "idle"} error={loaded.error} />

      {(vars.length > 0 || holders.length > 0) && (
        <div style={{ ...card, marginBottom: 12 }}>
          <div style={sectionTitle}>Variables</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 8 }}>
            {vars.map((v) => (
              <label key={v} style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 12, color: "#6b7280" }}>
                {`{{${v}}}`}
                <textarea aria-label={`Variable ${v}`} rows={2} value={values[v] ?? ""} onChange={(e) => setValues({ ...values, [v]: e.target.value })} style={{ ...inputStyle, ...mono }} />
              </label>
            ))}
            {holders.map((h) => (
              <label key={h} style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 12, color: "#6b7280" }}>
                placeholder “{h}” (JSON messages)
                <textarea aria-label={`Placeholder ${h}`} rows={2} value={holderJson[h] ?? ""} placeholder='[{"role": "user", "content": "hi"}]'
                  onChange={(e) => setHolderJson({ ...holderJson, [h]: e.target.value })} style={{ ...inputStyle, ...mono }} />
              </label>
            ))}
          </div>
          {"error" in inputs && <div style={{ color: "#dc2626", fontSize: 12, marginTop: 6 }}>{inputs.error}</div>}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
        <button type="button" style={buttonStyle} onClick={() => setRunSignal((n) => n + 1)}>Run all</button>
        <label style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 13 }}>
          <input type="checkbox" checked={opts.stream} onChange={(e) => setOpts({ ...opts, stream: e.target.checked })} />Stream
        </label>
        <label style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 13 }}>
          <input type="checkbox" checked={opts.trace} onChange={(e) => setOpts({ ...opts, trace: e.target.checked })} />Record as trace
        </label>
        <button type="button" style={{ ...inputStyle, cursor: "pointer" }} disabled={variants.length >= 4}
          onClick={() => setVariants([...variants, newVariant({ ...variants.at(-1)!, messages: variants.at(-1)!.messages.map((m) => ({ ...m })) })])}>
          + Variant
        </button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: `repeat(${variants.length}, minmax(0, 1fr))`, gap: 12, alignItems: "start" }}>
        {variants.map((v, i) => (
          <VariantCard key={v.id} variant={v} index={i} canRemove={variants.length > 1} runSignal={runSignal} inputs={inputs} source={source}
            opts={opts} connections={connections}
            onChange={(nv) => setVariants(variants.map((x) => (x.id === v.id ? nv : x)))}
            onRemove={() => setVariants(variants.filter((x) => x.id !== v.id))}
            onDuplicate={() => setVariants([...variants.slice(0, i + 1), newVariant({ ...v, messages: v.messages.map((m) => ({ ...m })) }), ...variants.slice(i + 1)].slice(0, 4))} />
        ))}
      </div>
    </Layout>
  );
}
