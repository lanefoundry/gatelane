import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { PageState, buttonStyle, card, fmtInt, fmtMs, fmtUsd, inputStyle, sectionTitle } from "../components/format";
import {
  createPromptVersion, getPlaygroundConfig, getRawPrompt, getTrace, runPlayground,
  type PlaygroundMessage, type PlaygroundResult, type PromptChatMessage,
} from "../lib/api";

const mono = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 13 } as const;

interface Variant {
  id: number;
  messages: PlaygroundMessage[];
  model: string;
  temperature: string;
  maxTokens: string;
}

interface Source {
  label: string;
  promptName?: string;
  promptType?: "text" | "chat";
}

let nextId = 1;
const newVariant = (v: Partial<Variant> = {}): Variant => ({
  id: nextId++,
  messages: v.messages ?? [{ role: "system", content: "You are a helpful assistant." }, { role: "user", content: "{{question}}" }],
  model: v.model ?? "",
  temperature: v.temperature ?? "",
  maxTokens: v.maxTokens ?? "",
});

/** Messages from a prompt version, or from a generation's stored input. */
function toMessages(input: unknown): PlaygroundMessage[] {
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (Array.isArray(input)) {
    const out: PlaygroundMessage[] = [];
    for (const m of input as Array<Record<string, unknown>>) {
      if (m?.type === "placeholder" && typeof m.name === "string") out.push({ type: "placeholder", name: m.name });
      else if (m && typeof m.role === "string") {
        const role = m.role === "system" || m.role === "assistant" ? m.role : "user";
        const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
        out.push({ role, content });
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
      if ("type" in m) holders.add(m.name);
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
            {"type" in m ? (
              <>
                <span style={{ fontSize: 12, color: "#6b7280" }}>placeholder</span>
                <input aria-label="Placeholder name" value={m.name} onChange={(e) => set(i, { type: "placeholder", name: e.target.value })}
                  style={{ ...inputStyle, padding: "2px 6px", width: 140 }} />
              </>
            ) : (
              <select aria-label="Role" value={m.role} onChange={(e) => set(i, { ...m, role: e.target.value as "system" | "user" | "assistant" })}
                style={{ ...inputStyle, padding: "2px 6px" }}>
                <option value="system">system</option><option value="user">user</option><option value="assistant">assistant</option>
              </select>
            )}
            <button type="button" aria-label="Remove message" onClick={() => onChange(messages.filter((_, j) => j !== i))}
              style={{ marginLeft: "auto", border: "none", background: "none", color: "#9ca3af", cursor: "pointer" }}>×</button>
          </div>
          {!("type" in m) && (
            <textarea aria-label={`${m.role} message`} rows={Math.min(10, Math.max(2, m.content.split("\n").length))} value={m.content}
              onChange={(e) => set(i, { ...m, content: e.target.value })} style={{ ...inputStyle, ...mono, width: "100%", boxSizing: "border-box" }} />
          )}
        </div>
      ))}
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" style={{ ...inputStyle, cursor: "pointer" }}
          onClick={() => {
            const last = messages.at(-1);
            onChange([...messages, { role: last && "role" in last && last.role === "user" ? "assistant" : "user", content: "" }]);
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
  const single = variant.messages.length === 1 && !("type" in variant.messages[0]!) && variant.messages[0]!.role === "user";
  const asText = source?.promptType === "text" && single;
  const save = useMutation({
    mutationFn: () => createPromptVersion({
      name: name.trim(),
      type: asText ? "text" : "chat",
      prompt: asText ? (variant.messages[0] as { content: string }).content : (variant.messages as PromptChatMessage[]),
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

function Output({ result, error, pending }: { result?: PlaygroundResult; error: unknown; pending: boolean }) {
  if (pending) return <div style={{ color: "#6b7280", fontSize: 13 }}>Running…</div>;
  if (error) return <div style={{ color: "#dc2626", fontSize: 13, whiteSpace: "pre-wrap" }}>{String(error)}</div>;
  if (!result) return <div style={{ color: "#9ca3af", fontSize: 13 }}>Output appears here.</div>;
  return (
    <div>
      <pre style={{ ...mono, whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0, background: "#f9fafb", padding: 8, borderRadius: 6 }}>{result.output || "(empty)"}</pre>
      <div style={{ fontSize: 12, color: "#6b7280", marginTop: 6 }}>
        {result.model ?? result.provider} · {fmtMs(result.latencyMs)} · {fmtInt(result.tokensIn)} → {fmtInt(result.tokensOut)} tokens
        {result.costUsd != null ? ` · ${fmtUsd(result.costUsd)}` : ""}{result.finishReason && result.finishReason !== "stop" ? ` · ${result.finishReason}` : ""}
      </div>
    </div>
  );
}

function VariantCard({ variant, index, canRemove, runSignal, inputs, source, onChange, onRemove, onDuplicate }: {
  variant: Variant; index: number; canRemove: boolean; runSignal: number; source: Source | null;
  inputs: { variables: Record<string, string>; placeholders: Record<string, unknown> } | { error: string };
  onChange: (v: Variant) => void; onRemove: () => void; onDuplicate: () => void;
}) {
  const run = useMutation({
    mutationFn: () => {
      if ("error" in inputs) throw new Error(inputs.error);
      return runPlayground({
        messages: variant.messages, ...inputs,
        ...(variant.model.trim() ? { model: variant.model.trim() } : {}),
        ...(variant.temperature !== "" ? { temperature: Number(variant.temperature) } : {}),
        ...(variant.maxTokens !== "" ? { maxTokens: Number(variant.maxTokens) } : {}),
      });
    },
  });
  const { mutate } = run;
  useEffect(() => {
    if (runSignal > 0) mutate();
  }, [runSignal, mutate]);
  const set = (k: "model" | "temperature" | "maxTokens") => (e: { target: { value: string } }) => onChange({ ...variant, [k]: e.target.value });

  return (
    <div style={{ ...card, display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ fontWeight: 700 }}>Variant {index + 1}</span>
        <button type="button" style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px", marginLeft: "auto" }} onClick={onDuplicate}>Duplicate</button>
        {canRemove && <button type="button" style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px" }} onClick={onRemove}>Remove</button>}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 6 }}>
        <input aria-label="Model" placeholder="model (worker default)" value={variant.model} onChange={set("model")} style={inputStyle} />
        <input aria-label="Temperature" placeholder="temperature" value={variant.temperature} onChange={set("temperature")} style={inputStyle} />
        <input aria-label="Max tokens" placeholder="max tokens" value={variant.maxTokens} onChange={set("maxTokens")} style={inputStyle} />
      </div>
      <MessageEditor messages={variant.messages} onChange={(messages) => onChange({ ...variant, messages })} />
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" style={buttonStyle} disabled={run.isPending || variant.messages.length === 0} onClick={() => run.mutate()}>Run</button>
      </div>
      <Output result={run.data} error={run.error} pending={run.isPending} />
      <SaveAsPrompt variant={variant} source={source} />
    </div>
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

  const loaded = useQuery({
    queryKey: ["playground-source", promptName, promptVersion, traceId, observationId],
    enabled: !!(promptName && promptVersion) || !!(traceId && observationId),
    queryFn: async () => {
      if (promptName && promptVersion) {
        const p = await getRawPrompt(promptName, promptVersion);
        return {
          source: { label: `${p.name} v${p.version}`, promptName: p.name, promptType: p.type } as Source,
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
        Runs through the worker’s LLM settings
        {config.data ? ` (${config.data.provider}${config.data.defaultModel ? `, default model ${config.data.defaultModel}` : ""})` : ""}.
        {config.data && !config.data.configured && <span style={{ color: "#dc2626" }}> No API key is configured — set GATELANE_JUDGE_API_KEY.</span>}
        {" "}Prompt references (<code>@@@langfusePrompt:…@@@</code>) are expanded at run time. Runs are not recorded as traces.
      </p>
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
        <button type="button" style={{ ...inputStyle, cursor: "pointer" }} disabled={variants.length >= 4}
          onClick={() => setVariants([...variants, newVariant({ ...variants.at(-1)!, messages: variants.at(-1)!.messages.map((m) => ({ ...m })) })])}>
          + Variant
        </button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: `repeat(${variants.length}, minmax(0, 1fr))`, gap: 12, alignItems: "start" }}>
        {variants.map((v, i) => (
          <VariantCard key={v.id} variant={v} index={i} canRemove={variants.length > 1} runSignal={runSignal} inputs={inputs} source={source}
            onChange={(nv) => setVariants(variants.map((x) => (x.id === v.id ? nv : x)))}
            onRemove={() => setVariants(variants.filter((x) => x.id !== v.id))}
            onDuplicate={() => setVariants([...variants.slice(0, i + 1), newVariant({ ...v, messages: v.messages.map((m) => ({ ...m })) }), ...variants.slice(i + 1)].slice(0, 4))} />
        ))}
      </div>
    </Layout>
  );
}
