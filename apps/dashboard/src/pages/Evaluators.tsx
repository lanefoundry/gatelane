import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, Pill, buttonStyle, card, fmtTime, inputStyle, sectionTitle, shortId } from "../components/format";
import {
  createEvaluator, getEvaluatorJobs, getEvaluators, runEvaluatorNow, updateEvaluator,
  OBSERVATION_TYPES, type Evaluator, type EvaluatorJob, type JudgeScoreType, type ReplyFormat,
} from "../lib/api";

const DEFAULT_PROMPT = `Rate how helpful the assistant's answer is for the user's request.

User request:
{{input}}

Assistant answer:
{{output}}

1 = fully resolves the request, 0 = unhelpful or wrong.`;

function CreateEvaluatorForm() {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    name: "", scoreName: "", scoreDataType: "NUMERIC" as JudgeScoreType, prompt: DEFAULT_PROMPT,
    target: "trace" as Evaluator["target"], observationType: "generation", observationName: "", model: "",
    traceName: "", tags: "", samplingRate: "1", delaySeconds: "30", judgeModel: "", replyFormat: "json" as ReplyFormat,
  });
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  // Classifiers read the raw text and answer a verdict, so they get their own prompt and score.
  const setFormat = (e: { target: { value: string } }) => {
    const f = e.target.value as ReplyFormat;
    if (f === "json") setForm({ ...form, replyFormat: f, prompt: DEFAULT_PROMPT });
    else setForm({ ...form, replyFormat: f, prompt: "{{input}}", scoreDataType: "BOOLEAN", scoreName: form.scoreName || (f === "llama-guard" ? "unsafe" : "prompt_injection") });
  };
  const create = useMutation({
    mutationFn: () => createEvaluator({
      name: form.name.trim(), scoreName: form.scoreName.trim(), scoreDataType: form.scoreDataType, prompt: form.prompt, target: form.target,
      samplingRate: Number(form.samplingRate), delaySeconds: Number(form.delaySeconds),
      ...(form.judgeModel.trim() ? { judgeModel: form.judgeModel.trim() } : {}),
      ...(form.replyFormat !== "json" ? { replyFormat: form.replyFormat } : {}),
      filter: {
        ...(form.traceName.trim() ? { name: form.traceName.trim() } : {}),
        ...(form.tags.trim() ? { tags: form.tags.split(",").map((t) => t.trim()).filter(Boolean) } : {}),
        ...(form.target === "observation"
          ? {
              ...(form.observationType ? { observationType: form.observationType } : {}),
              ...(form.observationName.trim() ? { observationName: form.observationName.trim() } : {}),
              ...(form.model.trim() ? { model: form.model.trim() } : {}),
            }
          : {}),
      },
    }),
    onSuccess: () => {
      setForm({ ...form, name: "", scoreName: "" });
      void queryClient.invalidateQueries({ queryKey: ["evaluators"] });
    },
  });
  const label = (text: string, el: React.ReactNode) => (
    <label style={{ fontSize: 12, color: "#6b7280", display: "flex", flexDirection: "column", gap: 4 }}>{text}{el}</label>
  );
  return (
    <form style={{ ...card, display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 10, marginBottom: 16 }}
      onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
      {label("Name", <input value={form.name} onChange={set("name")} style={inputStyle} />)}
      {label("Score name", <input value={form.scoreName} onChange={set("scoreName")} style={inputStyle} />)}
      {label("Score type", (
        <select value={form.scoreDataType} onChange={set("scoreDataType")} style={inputStyle}>
          <option value="NUMERIC">numeric (0–1)</option><option value="BOOLEAN">boolean</option><option value="CATEGORICAL">categorical</option>
        </select>
      ))}
      {label("Model replies as", (
        <select value={form.replyFormat} onChange={setFormat} style={inputStyle}>
          <option value="json">LLM judge (JSON score)</option>
          <option value="llama-guard">Llama Guard (safe / unsafe)</option>
          <option value="hf-classifier">text classifier, e.g. Prompt Guard</option>
        </select>
      ))}
      {label(form.replyFormat === "hf-classifier" ? "Classifier URL (optional)" : "Judge model (optional)", (
        <input placeholder={form.replyFormat === "hf-classifier" ? "GATELANE_CLASSIFIER_URL" : form.replyFormat === "llama-guard" ? "e.g. llama-guard-3-8b" : "worker default"} value={form.judgeModel} onChange={set("judgeModel")} style={inputStyle} />
      ))}
      {label("Evaluate", (
        <select value={form.target} onChange={set("target")} style={inputStyle}>
          <option value="trace">whole traces</option><option value="observation">single observations</option>
        </select>
      ))}
      {form.target === "observation" && (<>
        {label("Observation type", (
          <select value={form.observationType} onChange={set("observationType")} style={inputStyle}>
            <option value="">any</option>
            {OBSERVATION_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        ))}
        {label("Observation named", <input placeholder="any" value={form.observationName} onChange={set("observationName")} style={inputStyle} />)}
        {label("Model", <input placeholder="any" value={form.model} onChange={set("model")} style={inputStyle} />)}
      </>)}
      {label("Only traces named", <input placeholder="any" value={form.traceName} onChange={set("traceName")} style={inputStyle} />)}
      {label("With all tags", <input placeholder="prod, beta" value={form.tags} onChange={set("tags")} style={inputStyle} />)}
      {label("Sampling rate (0–1)", <input value={form.samplingRate} onChange={set("samplingRate")} style={inputStyle} />)}
      {label("Delay before judging (s)", <input value={form.delaySeconds} onChange={set("delaySeconds")} style={inputStyle} />)}
      <div style={{ gridColumn: "1 / -1" }}>
        {label(form.target === "observation"
          ? "Prompt — variables: {{input}} {{output}} {{metadata}} {{name}} {{model}} {{type}}"
          : "Prompt — variables: {{input}} {{output}} {{metadata}} {{name}} {{tags}}", (
          <textarea value={form.prompt} onChange={set("prompt")} rows={8} style={{ ...inputStyle, fontFamily: "ui-monospace, monospace" }} />
        ))}
      </div>
      <div style={{ gridColumn: "1 / -1", display: "flex", gap: 8, alignItems: "center" }}>
        <button type="submit" style={buttonStyle} disabled={!form.name.trim() || !form.scoreName.trim() || create.isPending}>Create evaluator</button>
        <span style={{ fontSize: 12, color: "#6b7280" }}>Runs every 5 minutes on new data; use “Run now” to backfill.</span>
        {create.error && <span style={{ color: "#dc2626", fontSize: 12 }}>{String(create.error)}</span>}
      </div>
    </form>
  );
}

function Jobs({ id }: { id: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["evaluator-jobs", id], queryFn: () => getEvaluatorJobs(id) });
  return (
    <div style={{ ...card, marginTop: 8 }}>
      <div style={sectionTitle}>Recent jobs</div>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<EvaluatorJob>
          columns={[
            { key: "createdAt", label: "Time", render: (r) => fmtTime(r.createdAt) },
            { key: "traceId", label: "Trace", render: (r) => <a href={`#trace/${encodeURIComponent(r.traceId)}`} style={{ color: "#2563eb" }}>{shortId(r.traceId)}</a> },
            { key: "observationId", label: "Observation", render: (r) => (r.observationId ? shortId(r.observationId) : "—") },
            { key: "status", label: "Status", render: (r) => <Pill tone={r.status === "ERROR" ? "red" : r.status === "COMPLETED" ? "blue" : "gray"}>{r.status.toLowerCase()}</Pill> },
            { key: "error", label: "Error", render: (r) => <span style={{ color: "#991b1b", fontSize: 12 }}>{r.error ?? ""}</span> },
          ]}
          rows={data.jobs}
          emptyMessage="No jobs yet."
        />
      )}
    </div>
  );
}

export function EvaluatorsPage() {
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["evaluators"], queryFn: getEvaluators });
  const [open, setOpen] = useState<string | null>(null);
  const [backfill, setBackfill] = useState("");
  const refresh = (id?: string) => {
    void queryClient.invalidateQueries({ queryKey: ["evaluators"] });
    if (id) void queryClient.invalidateQueries({ queryKey: ["evaluator-jobs", id] });
  };
  const toggle = useMutation({ mutationFn: (e: Evaluator) => updateEvaluator(e.id, { enabled: !e.enabled }), onSuccess: () => refresh() });
  const run = useMutation({
    mutationFn: (id: string) => runEvaluatorNow(id, backfill ? new Date(backfill).toISOString() : undefined),
    onSuccess: (_r, id) => { setOpen(id); refresh(id); },
  });

  return (
    <Layout current="#evaluators">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Online evaluators</h1>
      <p style={{ color: "#6b7280", fontSize: 13, marginBottom: 16 }}>LLM-as-a-judge on production traces or single observations (e.g. every generation). Each trace or observation is judged at most once per evaluator; results are EVAL scores.</p>
      <CreateEvaluatorForm />
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, fontSize: 13 }}>
        <label htmlFor="backfill">“Run now” backfills from</label>
        <input id="backfill" type="datetime-local" value={backfill} onChange={(e) => setBackfill(e.target.value)} style={inputStyle} />
        <span style={{ color: "#6b7280" }}>(empty = only data newer than the evaluator)</span>
      </div>
      {run.data && <p style={{ fontSize: 13, color: "#166534", marginBottom: 8 }}>Run finished: {run.data.scored} scored, {run.data.skipped} skipped by sampling, {run.data.failed} failed.</p>}
      {run.error && <p style={{ fontSize: 13, color: "#dc2626", marginBottom: 8 }}>{String(run.error)}</p>}
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<Evaluator>
          columns={[
            { key: "name", label: "Name", render: (r) => <button type="button" onClick={() => setOpen(open === r.id ? null : r.id)} style={{ border: "none", background: "none", color: "#2563eb", fontWeight: 600, cursor: "pointer", padding: 0 }}>{r.name}</button> },
            { key: "scoreName", label: "Score", render: (r) => `${r.scoreName} (${r.scoreDataType.toLowerCase()})` },
            { key: "target", label: "Evaluates", render: (r) => (r.target === "observation" ? "observations" : "traces") },
            { key: "filter", label: "Filter", render: (r) => [
              r.filter.name && `name=${r.filter.name}`,
              r.filter.tags?.length && `tags=${r.filter.tags.join(",")}`,
              r.filter.observationType && `type=${r.filter.observationType}`,
              r.filter.observationName && `observation=${r.filter.observationName}`,
              r.filter.model && `model=${r.filter.model}`,
            ].filter(Boolean).join(" ") || "all" },
            { key: "samplingRate", label: "Sampling", render: (r) => `${Math.round(r.samplingRate * 100)}%` },
            { key: "completed", label: "Scored" },
            { key: "errors", label: "Errors", render: (r) => (r.errors ? <Pill tone="red">{r.errors}</Pill> : "0") },
            { key: "enabled", label: "Status", render: (r) => (
              <button type="button" onClick={() => toggle.mutate(r)} style={{ ...inputStyle, cursor: "pointer", padding: "2px 8px" }}>
                {r.enabled ? "Enabled — pause" : "Paused — enable"}
              </button>
            ) },
            { key: "id", label: "", render: (r) => <button type="button" style={{ ...buttonStyle, padding: "2px 10px" }} disabled={run.isPending} onClick={() => run.mutate(r.id)}>Run now</button> },
          ]}
          rows={data.evaluators}
          emptyMessage="No evaluators yet."
        />
      )}
      {open && <Jobs id={open} />}
    </Layout>
  );
}
