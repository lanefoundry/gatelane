import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { addEvalDatasetItem, enqueue, getEvalDatasets, getQueues } from "../lib/api";
import { buttonStyle, inputStyle } from "./format";

/** "Add to dataset" / "Add to queue" for a trace, or for one observation in it. */
export function TraceActions({ traceId, observationId }: { traceId: string; observationId?: string | null }) {
  const datasets = useQuery({ queryKey: ["eval-datasets"], queryFn: getEvalDatasets });
  const queues = useQuery({ queryKey: ["queues"], queryFn: getQueues });
  const [dataset, setDataset] = useState("");
  const [queue, setQueue] = useState("");
  const [msg, setMsg] = useState<string | null>(null);

  const addToDataset = useMutation({
    mutationFn: () => addEvalDatasetItem(dataset, observationId ? { sourceObservationId: observationId } : { sourceTraceId: traceId }),
    onSuccess: () => setMsg(`Added to dataset “${dataset}”.`),
  });
  const addToQueue = useMutation({
    mutationFn: () => enqueue(queue, [observationId ? { objectType: "OBSERVATION", objectId: observationId } : { objectType: "TRACE", objectId: traceId }]),
    onSuccess: (r) => setMsg(r.added ? "Added to queue." : "Already in that queue."),
  });
  const err = addToDataset.error ?? addToQueue.error;
  const what = observationId ? "observation" : "trace";

  return (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", fontSize: 13 }}>
      <select aria-label={`Dataset for this ${what}`} value={dataset} onChange={(e) => setDataset(e.target.value)} style={inputStyle}>
        <option value="">dataset…</option>
        {(datasets.data?.datasets ?? []).map((d) => <option key={d.id} value={d.name}>{d.name}</option>)}
      </select>
      <button type="button" style={buttonStyle} disabled={!dataset || addToDataset.isPending} onClick={() => addToDataset.mutate()}>Add {what} to dataset</button>
      <select aria-label={`Queue for this ${what}`} value={queue} onChange={(e) => setQueue(e.target.value)} style={inputStyle}>
        <option value="">queue…</option>
        {(queues.data?.queues ?? []).map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
      </select>
      <button type="button" style={buttonStyle} disabled={!queue || addToQueue.isPending} onClick={() => addToQueue.mutate()}>Add {what} to queue</button>
      {msg && !err && <span style={{ color: "#166534" }}>{msg}</span>}
      {err && <span style={{ color: "#dc2626" }}>{String(err)}</span>}
    </div>
  );
}
