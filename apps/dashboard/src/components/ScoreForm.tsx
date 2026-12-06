import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createScore, type Score } from "../lib/api";
import { buttonStyle, fmtScore, inputStyle } from "./format";

/** Manual annotation: add a score to a trace, observation or session. */
export function ScoreForm({ target, invalidate }: {
  target: { traceId?: string; observationId?: string; sessionId?: string };
  invalidate: unknown[];
}) {
  const [name, setName] = useState("");
  const [dataType, setDataType] = useState<Score["dataType"]>("NUMERIC");
  const [value, setValue] = useState("");
  const [comment, setComment] = useState("");
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: () => {
      const parsed =
        dataType === "NUMERIC" ? Number(value) : dataType === "BOOLEAN" ? value === "true" : value;
      // Langfuse stores corrections as a score named "output".
      const scoreName = dataType === "CORRECTION" ? "output" : name.trim();
      return createScore({ ...target, name: scoreName, value: parsed, dataType, source: "ANNOTATION", comment: comment || undefined });
    },
    onSuccess: () => {
      setValue("");
      setComment("");
      void queryClient.invalidateQueries({ queryKey: invalidate });
    },
  });

  const valid = (dataType === "CORRECTION" || name.trim() !== "") && value !== "" && (dataType !== "NUMERIC" || Number.isFinite(Number(value)));

  return (
    <form
      style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}
      onSubmit={(e) => { e.preventDefault(); if (valid) mutation.mutate(); }}
    >
      <input aria-label="Score name" placeholder={dataType === "CORRECTION" ? "output" : "name"} disabled={dataType === "CORRECTION"}
        value={dataType === "CORRECTION" ? "" : name} onChange={(e) => setName(e.target.value)} style={{ ...inputStyle, width: 120 }} />
      <select aria-label="Score type" value={dataType} onChange={(e) => { setDataType(e.target.value as Score["dataType"]); setValue(""); }} style={inputStyle}>
        <option value="NUMERIC">numeric</option>
        <option value="BOOLEAN">boolean</option>
        <option value="CATEGORICAL">categorical</option>
        <option value="TEXT">text</option>
        <option value="CORRECTION">corrected output</option>
      </select>
      {dataType === "BOOLEAN" ? (
        <select aria-label="Score value" value={value} onChange={(e) => setValue(e.target.value)} style={inputStyle}>
          <option value="">value</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : dataType === "TEXT" || dataType === "CORRECTION" ? (
        <textarea aria-label="Score value" rows={2} maxLength={dataType === "TEXT" ? 500 : undefined}
          placeholder={dataType === "TEXT" ? "note (max 500 characters)" : "the output it should have produced"}
          value={value} onChange={(e) => setValue(e.target.value)} style={{ ...inputStyle, flexBasis: "100%" }} />
      ) : (
        <input aria-label="Score value" placeholder="value" value={value} onChange={(e) => setValue(e.target.value)} style={{ ...inputStyle, width: 90 }} />
      )}
      <input aria-label="Comment" placeholder="comment (optional)" value={comment} onChange={(e) => setComment(e.target.value)} style={{ ...inputStyle, flex: 1, minWidth: 140 }} />
      <button type="submit" style={{ ...buttonStyle, opacity: valid ? 1 : 0.5 }} disabled={!valid || mutation.isPending}>
        Add score
      </button>
      {mutation.error && <span style={{ color: "#dc2626", fontSize: 12 }}>{String(mutation.error)}</span>}
    </form>
  );
}

export function ScoreList({ scores }: { scores: Score[] }) {
  if (scores.length === 0) return <div style={{ color: "#9ca3af", fontSize: 13 }}>No scores yet.</div>;
  return (
    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
      <tbody>
        {scores.map((s) => (
          <tr key={s.id} style={{ borderBottom: "1px solid #f3f4f6" }}>
            <td style={{ padding: "4px 6px", fontWeight: 600 }}>{s.dataType === "CORRECTION" ? "corrected output" : s.name}</td>
            <td style={{ padding: "4px 6px", whiteSpace: s.dataType === "TEXT" || s.dataType === "CORRECTION" ? "pre-wrap" : undefined }}>
              {s.dataType === "BOOLEAN" ? (s.value === 1 ? "true" : "false") : fmtScore(s.value)}
            </td>
            <td style={{ padding: "4px 6px", color: "#6b7280" }}>{s.source.toLowerCase()}</td>
            <td style={{ padding: "4px 6px", color: "#6b7280" }}>{s.comment ?? ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
