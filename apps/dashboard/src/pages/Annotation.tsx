import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, Payload, Pill, buttonStyle, card, inputStyle, sectionTitle } from "../components/format";
import {
  claimNext, completeItem, createQueue, createScoreConfig, getQueue, getQueues, getScoreConfigs, getSession, getTrace,
  type AnnotationQueue, type QueueItem, type Score, type ScoreConfig,
} from "../lib/api";

const USER_KEY = "gatelane.annotator";

function ScoreConfigForm() {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [dataType, setDataType] = useState<Score["dataType"]>("NUMERIC");
  const [min, setMin] = useState("0");
  const [max, setMax] = useState("1");
  const [categories, setCategories] = useState("");
  const create = useMutation({
    mutationFn: () => createScoreConfig({
      name: name.trim(), dataType,
      ...(dataType === "NUMERIC" ? { minValue: Number(min), maxValue: Number(max) } : {}),
      ...(dataType === "CATEGORICAL" ? { categories: categories.split(",").map((c) => c.trim()).filter(Boolean) } : {}),
    }),
    onSuccess: () => { setName(""); setCategories(""); void queryClient.invalidateQueries({ queryKey: ["score-configs"] }); },
  });
  return (
    <form style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }} onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }}>
      <input aria-label="Config name" placeholder="score name" value={name} onChange={(e) => setName(e.target.value)} style={{ ...inputStyle, width: 140 }} />
      <select aria-label="Data type" value={dataType} onChange={(e) => setDataType(e.target.value as Score["dataType"])} style={inputStyle}>
        <option value="NUMERIC">numeric</option><option value="BOOLEAN">boolean</option><option value="CATEGORICAL">categorical</option><option value="TEXT">text</option>
      </select>
      {dataType === "NUMERIC" && (<>
        <input aria-label="Min" value={min} onChange={(e) => setMin(e.target.value)} style={{ ...inputStyle, width: 60 }} />
        <input aria-label="Max" value={max} onChange={(e) => setMax(e.target.value)} style={{ ...inputStyle, width: 60 }} />
      </>)}
      {dataType === "CATEGORICAL" && (
        <input aria-label="Categories" placeholder="good, bad, unsure" value={categories} onChange={(e) => setCategories(e.target.value)} style={{ ...inputStyle, width: 200 }} />
      )}
      <button type="submit" style={buttonStyle} disabled={!name.trim() || create.isPending}>Add score config</button>
      {create.error && <span style={{ color: "#dc2626", fontSize: 12 }}>{String(create.error)}</span>}
    </form>
  );
}

export function AnnotationQueuesPage() {
  const queryClient = useQueryClient();
  const queues = useQuery({ queryKey: ["queues"], queryFn: getQueues });
  const configs = useQuery({ queryKey: ["score-configs"], queryFn: getScoreConfigs });
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const create = useMutation({
    mutationFn: () => createQueue({ name: name.trim(), scoreConfigIds: selected }),
    onSuccess: () => { setName(""); setSelected([]); void queryClient.invalidateQueries({ queryKey: ["queues"] }); },
  });
  const active = (configs.data?.configs ?? []).filter((c) => !c.archived);

  return (
    <Layout current="#annotation">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 16 }}>Annotation queues</h1>
      <div style={{ ...card, marginBottom: 16 }}>
        <div style={sectionTitle}>Score configs</div>
        <div style={{ marginBottom: 8 }}>
          {active.map((c) => (
            <Pill key={c.id}>{c.name}: {c.dataType === "NUMERIC" ? `${c.minValue ?? "-∞"}…${c.maxValue ?? "∞"}` : c.dataType === "CATEGORICAL" ? (c.categories ?? []).join(" / ") : c.dataType === "TEXT" ? "free text" : "true / false"}</Pill>
          ))}
          {active.length === 0 && <span style={{ color: "#9ca3af", fontSize: 13 }}>None yet — a queue needs at least one.</span>}
        </div>
        <ScoreConfigForm />
      </div>
      <form style={{ ...card, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 16 }}
        onSubmit={(e) => { e.preventDefault(); if (name.trim() && selected.length) create.mutate(); }}>
        <input aria-label="Queue name" placeholder="queue name" value={name} onChange={(e) => setName(e.target.value)} style={inputStyle} />
        {active.map((c) => (
          <label key={c.id} style={{ fontSize: 13, display: "inline-flex", gap: 4, alignItems: "center" }}>
            <input type="checkbox" checked={selected.includes(c.id)}
              onChange={(e) => setSelected(e.target.checked ? [...selected, c.id] : selected.filter((x) => x !== c.id))} />
            {c.name}
          </label>
        ))}
        <button type="submit" style={buttonStyle} disabled={!name.trim() || selected.length === 0 || create.isPending}>Create queue</button>
        {create.error && <span style={{ color: "#dc2626", fontSize: 12 }}>{String(create.error)}</span>}
      </form>
      <PageState isLoading={queues.isLoading} error={queues.error} />
      {queues.data && (
        <DataTable<AnnotationQueue>
          columns={[
            { key: "name", label: "Queue", render: (r) => <a href={`#queue/${encodeURIComponent(r.id)}`} style={{ color: "#2563eb", fontWeight: 600 }}>{r.name}</a> },
            { key: "pending", label: "Pending" },
            { key: "completed", label: "Completed" },
          ]}
          rows={queues.data.queues}
          emptyMessage="No queues. Add traces to a queue from the trace page."
        />
      )}
    </Layout>
  );
}

function ItemContext({ item }: { item: QueueItem }) {
  const traceId = item.objectType === "SESSION" ? null : item.traceId ?? item.objectId;
  const trace = useQuery({ queryKey: ["trace", traceId], queryFn: () => getTrace(traceId!), enabled: !!traceId });
  const session = useQuery({ queryKey: ["session", item.objectId], queryFn: () => getSession(item.objectId), enabled: item.objectType === "SESSION" });

  if (item.objectType === "SESSION") {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {(session.data?.traces ?? []).map((t, i) => (
          <div key={t.id} style={card}>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>#{i + 1} {t.name}</div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div><div style={sectionTitle}>Input</div><Payload value={t.input} /></div>
              <div><div style={sectionTitle}>Output</div><Payload value={t.output} /></div>
            </div>
          </div>
        ))}
      </div>
    );
  }
  const t = trace.data;
  if (!t) return <PageState isLoading={trace.isLoading} error={trace.error} />;
  const obs = item.objectType === "OBSERVATION" ? t.observations.find((o) => o.id === item.objectId) : null;
  const subject = obs ?? t;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ fontSize: 13 }}>
        <a href={`#trace/${encodeURIComponent(t.id)}`} style={{ color: "#2563eb" }}>{t.name ?? t.id}</a>
        {obs && <> › <Pill>{obs.type}</Pill>{obs.name}</>}
      </div>
      <div style={card}><div style={sectionTitle}>Input</div><Payload value={subject.input} /></div>
      <div style={card}><div style={sectionTitle}>Output</div><Payload value={subject.output} /></div>
    </div>
  );
}

function AnnotateForm({ configs, onSubmit, pending }: {
  configs: ScoreConfig[];
  onSubmit: (scores: Array<{ configId: string; value: number | string | boolean; comment?: string }>) => void;
  pending: boolean;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [comment, setComment] = useState("");
  const parsed = configs.map((c) => {
    const raw = values[c.id] ?? "";
    if (raw === "") return null;
    if (c.dataType === "NUMERIC") return Number.isFinite(Number(raw)) ? { configId: c.id, value: Number(raw) } : null;
    if (c.dataType === "BOOLEAN") return { configId: c.id, value: raw === "true" };
    return { configId: c.id, value: raw };
  });
  const filled = parsed.filter((p): p is NonNullable<typeof p> => p !== null);
  return (
    <form style={{ ...card, display: "flex", flexDirection: "column", gap: 10 }}
      onSubmit={(e) => { e.preventDefault(); if (filled.length) onSubmit(filled.map((f, i) => (i === 0 && comment ? { ...f, comment } : f))); }}>
      <div style={sectionTitle}>Scores</div>
      {configs.map((c) => (
        <label key={c.id} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
          <span style={{ width: 140, fontWeight: 600 }}>{c.name}</span>
          {c.dataType === "NUMERIC" && (
            <input type="number" step="any" min={c.minValue ?? undefined} max={c.maxValue ?? undefined} value={values[c.id] ?? ""}
              onChange={(e) => setValues({ ...values, [c.id]: e.target.value })} style={{ ...inputStyle, width: 100 }} />
          )}
          {c.dataType === "TEXT" && (
            <textarea rows={2} maxLength={500} value={values[c.id] ?? ""} onChange={(e) => setValues({ ...values, [c.id]: e.target.value })}
              style={{ ...inputStyle, flex: 1 }} />
          )}
          {(c.dataType === "BOOLEAN" || c.dataType === "CATEGORICAL") && (
            <select value={values[c.id] ?? ""} onChange={(e) => setValues({ ...values, [c.id]: e.target.value })} style={inputStyle}>
              <option value="">—</option>
              {(c.dataType === "BOOLEAN" ? ["true", "false"] : c.categories ?? []).map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          )}
          {c.dataType === "NUMERIC" && <span style={{ color: "#6b7280" }}>{c.minValue ?? ""}…{c.maxValue ?? ""}</span>}
        </label>
      ))}
      <input aria-label="Comment" placeholder="comment (optional)" value={comment} onChange={(e) => setComment(e.target.value)} style={inputStyle} />
      <button type="submit" style={{ ...buttonStyle, alignSelf: "flex-start" }} disabled={filled.length === 0 || pending}>Submit & next</button>
    </form>
  );
}

export function QueueDetailPage({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const queue = useQuery({ queryKey: ["queue", id], queryFn: () => getQueue(id) });
  const [user, setUser] = useState(() => localStorage.getItem(USER_KEY) ?? "");
  const [item, setItem] = useState<QueueItem | null | undefined>(undefined);

  const next = useMutation({
    mutationFn: () => { localStorage.setItem(USER_KEY, user); return claimNext(id, user); },
    onSuccess: (r) => setItem(r.item),
  });
  const complete = useMutation({
    mutationFn: (scores: Parameters<typeof completeItem>[2]["scores"]) => completeItem(id, item!.id, { author: user, scores }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["queues"] }); next.mutate(); },
  });

  return (
    <Layout current="#annotation">
      <a href="#annotation" style={{ color: "#2563eb", fontSize: 13 }}>← Annotation queues</a>
      <PageState isLoading={queue.isLoading} error={queue.error} />
      {queue.data && (
        <>
          <h1 style={{ fontSize: 22, fontWeight: 700, margin: "8px 0 16px" }}>{queue.data.name}</h1>
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 16 }}>
            <input aria-label="Your name" placeholder="your name" value={user} onChange={(e) => setUser(e.target.value)} style={inputStyle} />
            <button type="button" style={buttonStyle} disabled={!user.trim() || next.isPending} onClick={() => next.mutate()}>
              {item ? "Skip to next" : "Start annotating"}
            </button>
            {(next.error || complete.error) && <span style={{ color: "#dc2626", fontSize: 13 }}>{String(next.error ?? complete.error)}</span>}
          </div>
          {item === null && <div style={{ ...card, color: "#166534" }}>Queue is empty — nothing left for you.</div>}
          {item && (
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 3fr) minmax(0, 2fr)", gap: 16, alignItems: "start" }}>
              <ItemContext item={item} />
              <AnnotateForm key={item.id} configs={queue.data.scoreConfigs.filter((c) => !c.archived)} pending={complete.isPending} onSubmit={(s) => complete.mutate(s)} />
            </div>
          )}
        </>
      )}
    </Layout>
  );
}
