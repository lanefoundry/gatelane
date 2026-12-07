import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, Pill, buttonStyle, inputStyle } from "../components/format";
import { createModelPrice, deleteModelPrice, getModelPrices, type ModelPrice } from "../lib/api";

export function ModelPricesPage() {
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["model-prices"], queryFn: getModelPrices });
  const empty = { modelPattern: "", input: "", output: "", cacheRead: "", cacheWrite: "", startDate: "" };
  const [form, setForm] = useState(empty);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["model-prices"] });
  const create = useMutation({
    mutationFn: () => createModelPrice({
      modelPattern: form.modelPattern.trim(), inputPerMillion: Number(form.input), outputPerMillion: Number(form.output),
      ...(form.cacheRead !== "" ? { cacheReadPerMillion: Number(form.cacheRead) } : {}),
      ...(form.cacheWrite !== "" ? { cacheWritePerMillion: Number(form.cacheWrite) } : {}),
      ...(form.startDate ? { startDate: new Date(form.startDate).toISOString() } : {}),
    }),
    onSuccess: () => { setForm(empty); refresh(); },
  });
  const remove = useMutation({ mutationFn: deleteModelPrice, onSuccess: refresh });
  const valid = form.modelPattern.trim() && Number.isFinite(Number(form.input)) && Number.isFinite(Number(form.output)) && form.input !== "" && form.output !== "";

  return (
    <Layout current="#model-prices">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Model prices</h1>
      <p style={{ color: "#6b7280", fontSize: 13, marginBottom: 16, maxWidth: 760 }}>
        Used to compute cost for generations that report tokens but no cost. Custom prices (regex on the model name, newest start date wins)
        override the built-in table. Cache reads and cache writes use their own price when set, otherwise the input price.
        Explicit costs sent with a generation are never overwritten. New prices apply to data ingested afterwards.
      </p>
      <form style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }} onSubmit={(e) => { e.preventDefault(); if (valid) create.mutate(); }}>
        <input aria-label="Model regex" placeholder="model regex, e.g. ^gpt-5" value={form.modelPattern} onChange={(e) => setForm({ ...form, modelPattern: e.target.value })} style={inputStyle} />
        <input aria-label="Input price" placeholder="input $ / 1M" value={form.input} onChange={(e) => setForm({ ...form, input: e.target.value })} style={{ ...inputStyle, width: 120 }} />
        <input aria-label="Output price" placeholder="output $ / 1M" value={form.output} onChange={(e) => setForm({ ...form, output: e.target.value })} style={{ ...inputStyle, width: 120 }} />
        <input aria-label="Cache read price" placeholder="cache read $ / 1M" value={form.cacheRead} onChange={(e) => setForm({ ...form, cacheRead: e.target.value })} style={{ ...inputStyle, width: 140 }} />
        <input aria-label="Cache write price" placeholder="cache write $ / 1M" value={form.cacheWrite} onChange={(e) => setForm({ ...form, cacheWrite: e.target.value })} style={{ ...inputStyle, width: 140 }} />
        <input aria-label="Start date" type="date" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} style={inputStyle} />
        <button type="submit" style={buttonStyle} disabled={!valid || create.isPending}>Add price</button>
        {create.error && <span style={{ color: "#dc2626", fontSize: 13 }}>{String(create.error)}</span>}
      </form>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<ModelPrice>
          columns={[
            { key: "modelPattern", label: "Model regex", render: (r) => <><code>{r.modelPattern}</code>{r.shared && <> <Pill>shared</Pill></>}</> },
            { key: "inputPerMillion", label: "Input $/1M" },
            { key: "outputPerMillion", label: "Output $/1M" },
            { key: "cacheReadPerMillion", label: "Cache read $/1M", render: (r) => r.cacheReadPerMillion ?? "= input" },
            { key: "cacheWritePerMillion", label: "Cache write $/1M", render: (r) => r.cacheWritePerMillion ?? "= input" },
            { key: "startDate", label: "From", render: (r) => r.startDate?.slice(0, 10) ?? "always" },
            { key: "id", label: "", render: (r) => r.shared ? <span title="Shared by every project; it cannot be deleted from a project" style={{ color: "#9ca3af", fontSize: 12 }}>global</span> : <button type="button" style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px" }} onClick={() => remove.mutate(r.id)}>Delete</button> },
          ]}
          rows={data.prices}
          emptyMessage="No custom prices — the built-in table is used."
        />
      )}
    </Layout>
  );
}
