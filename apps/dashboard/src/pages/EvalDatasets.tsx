import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, Payload, Pill, buttonStyle, card, fmtTime, inputStyle, sectionTitle, shortId } from "../components/format";
import {
  addEvalDatasetItem, createEvalDataset, freezeEvalDataset, getEvalDataset, getEvalDatasets, setEvalDatasetItemStatus,
  type EvalDataset,
} from "../lib/api";

export function EvalDatasetsPage() {
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["eval-datasets"], queryFn: getEvalDatasets });
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const create = useMutation({
    mutationFn: () => createEvalDataset({ name: name.trim(), description }),
    onSuccess: () => { setName(""); setDescription(""); void queryClient.invalidateQueries({ queryKey: ["eval-datasets"] }); },
  });

  return (
    <Layout current="#eval-datasets">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Eval datasets</h1>
      <p style={{ color: "#6b7280", fontSize: 13, marginBottom: 16 }}>
        Editable test sets. Add items by hand or from a trace; freeze one to get an immutable, content-hashed dataset the promotion gate can replay.
      </p>
      <form
        style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}
        onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }}
      >
        <input aria-label="Dataset name" placeholder="name" value={name} onChange={(e) => setName(e.target.value)} style={inputStyle} />
        <input aria-label="Description" placeholder="description" value={description} onChange={(e) => setDescription(e.target.value)} style={{ ...inputStyle, minWidth: 280 }} />
        <button type="submit" style={buttonStyle} disabled={!name.trim() || create.isPending}>Create dataset</button>
        {create.error && <span style={{ color: "#dc2626", fontSize: 13 }}>{String(create.error)}</span>}
      </form>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<EvalDataset>
          columns={[
            { key: "name", label: "Name", render: (r) => <a href={`#eval-dataset/${encodeURIComponent(r.name)}`} style={{ color: "#2563eb", fontWeight: 600 }}>{r.name}</a> },
            { key: "description", label: "Description" },
            { key: "itemCount", label: "Active items" },
            { key: "updatedAt", label: "Updated", render: (r) => fmtTime(r.updatedAt) },
          ]}
          rows={data.datasets}
          emptyMessage="No eval datasets yet."
        />
      )}
    </Layout>
  );
}

function parseMaybeJson(text: string): unknown {
  const t = text.trim();
  if (!t) return undefined;
  try { return JSON.parse(t); } catch { return text; }
}

export function EvalDatasetDetailPage({ name }: { name: string }) {
  const queryClient = useQueryClient();
  const key = ["eval-dataset", name];
  const { data, isLoading, error } = useQuery({ queryKey: key, queryFn: () => getEvalDataset(name) });
  const [input, setInput] = useState("");
  const [expected, setExpected] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: key });

  const add = useMutation({
    mutationFn: () => addEvalDatasetItem(name, { input: parseMaybeJson(input), expectedOutput: parseMaybeJson(expected) }),
    onSuccess: () => { setInput(""); setExpected(""); refresh(); },
  });
  const toggle = useMutation({
    mutationFn: (v: { id: string; status: "ACTIVE" | "ARCHIVED" }) => setEvalDatasetItemStatus(name, v.id, v.status),
    onSuccess: refresh,
  });
  const freeze = useMutation({ mutationFn: () => freezeEvalDataset(name) });

  const items = (data?.items ?? []).filter((i) => showArchived || i.status === "ACTIVE");

  return (
    <Layout current="#eval-datasets">
      <a href="#eval-datasets" style={{ color: "#2563eb", fontSize: 13 }}>← Eval datasets</a>
      <div style={{ display: "flex", alignItems: "baseline", gap: 12, margin: "8px 0 16px" }}>
        <h1 style={{ fontSize: 22, fontWeight: 700 }}>{name}</h1>
        <button type="button" style={buttonStyle} disabled={freeze.isPending} onClick={() => freeze.mutate()}>Freeze for gate</button>
        {freeze.data && (
          <span style={{ fontSize: 13, color: "#166534" }}>
            {freeze.data.reused ? "Unchanged since last freeze" : "Frozen"}: {freeze.data.itemCount} items, <code>{freeze.data.contentHash.slice(0, 19)}…</code>
          </span>
        )}
        {freeze.error && <span style={{ fontSize: 13, color: "#dc2626" }}>{String(freeze.error)}</span>}
      </div>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <>
          <form
            style={{ ...card, display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 8, marginBottom: 16, alignItems: "end" }}
            onSubmit={(e) => { e.preventDefault(); if (input.trim()) add.mutate(); }}
          >
            <label style={{ fontSize: 12, color: "#6b7280" }}>Input (text or JSON)
              <textarea value={input} onChange={(e) => setInput(e.target.value)} rows={3} style={{ ...inputStyle, width: "100%", display: "block", marginTop: 4, fontFamily: "ui-monospace, monospace" }} />
            </label>
            <label style={{ fontSize: 12, color: "#6b7280" }}>Expected output (optional)
              <textarea value={expected} onChange={(e) => setExpected(e.target.value)} rows={3} style={{ ...inputStyle, width: "100%", display: "block", marginTop: 4, fontFamily: "ui-monospace, monospace" }} />
            </label>
            <button type="submit" style={buttonStyle} disabled={!input.trim() || add.isPending}>Add item</button>
            {add.error && <span style={{ color: "#dc2626", fontSize: 13 }}>{String(add.error)}</span>}
          </form>
          <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center", marginBottom: 8 }}>
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived
          </label>
          {items.length === 0 && <div style={{ ...card, color: "#9ca3af" }}>No items. Add one above, or use “Add to dataset” on a trace.</div>}
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {items.map((it) => (
              <div key={it.id} style={{ ...card, opacity: it.status === "ARCHIVED" ? 0.6 : 1 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, fontSize: 12, color: "#6b7280" }}>
                  <code>{shortId(it.id, 12)}</code>
                  {it.status === "ARCHIVED" && <Pill>archived</Pill>}
                  {it.sourceTraceId && <a href={`#trace/${encodeURIComponent(it.sourceTraceId)}`} style={{ color: "#2563eb" }}>from trace {shortId(it.sourceTraceId)}</a>}
                  <span style={{ marginLeft: "auto" }}>{fmtTime(it.createdAt)}</span>
                  <button
                    type="button"
                    style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px" }}
                    onClick={() => toggle.mutate({ id: it.id, status: it.status === "ACTIVE" ? "ARCHIVED" : "ACTIVE" })}
                  >
                    {it.status === "ACTIVE" ? "Archive" : "Restore"}
                  </button>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                  <div><div style={sectionTitle}>Input</div><Payload value={it.input} /></div>
                  <div><div style={sectionTitle}>Expected</div><Payload value={it.expectedOutput} /></div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </Layout>
  );
}
