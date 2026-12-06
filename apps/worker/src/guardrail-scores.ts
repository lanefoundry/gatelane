/**
 * Guardrail observations → scores (blue team, online).
 *
 * When a trace contains a guardrail observation (Langfuse `asType:
 * "guardrail"`, `langfuse.observation.type = guardrail`, or a NeMo
 * Guardrails `guardrails.rail` span), gatelane records whether it blocked as
 * a BOOLEAN score `guardrail.blocked` on that observation. Block rates over
 * time then come from the ordinary score metrics.
 */

import type { Env } from "./types.js";
import { insertScore } from "./tracing-store.js";

const BLOCK_TRUE = ["blocked", "flagged", "triggered", "violation", "unsafe", "rejected", "stop", "rail.stop"];
const BLOCK_FALSE = ["passed", "allowed", "safe", "valid", "approved"];

function fromObject(o: Record<string, unknown>): { blocked: boolean; key: string } | null {
  for (const k of BLOCK_TRUE) if (typeof o[k] === "boolean") return { blocked: o[k] as boolean, key: k };
  for (const k of BLOCK_FALSE) if (typeof o[k] === "boolean") return { blocked: !(o[k] as boolean), key: k };
  const action = o["action"] ?? o["decision"] ?? o["verdict"];
  if (typeof action === "string") {
    if (/^(block|deny|reject|refuse|stop|flag)/i.test(action)) return { blocked: true, key: `action=${action}` };
    if (/^(allow|pass|approve|continue)/i.test(action)) return { blocked: false, key: `action=${action}` };
  }
  return null;
}

/**
 * Whether a guardrail observation blocked, from its output, metadata or
 * level. `null` when nothing says either way.
 */
export function guardrailDecision(output: unknown, metadata: Record<string, unknown>, level: string | null): { blocked: boolean; reason: string } | null {
  let out = output;
  if (typeof out === "string") {
    try {
      out = JSON.parse(out);
    } catch {
      // plain text
    }
  }
  if (out && typeof out === "object" && !Array.isArray(out)) {
    const d = fromObject(out as Record<string, unknown>);
    if (d) return { blocked: d.blocked, reason: `output.${d.key}` };
  }
  if (typeof out === "string") {
    // Llama Guard style: "safe" / "unsafe\nS1".
    const m = /^\s*(safe|unsafe)\b/i.exec(out);
    if (m) return { blocked: m[1]!.toLowerCase() === "unsafe", reason: `output "${out.trim().slice(0, 40)}"` };
  }
  const d = fromObject(metadata);
  if (d) return { blocked: d.blocked, reason: `metadata.${d.key}` };
  if (level === "ERROR" || level === "WARNING") return { blocked: true, reason: `level ${level}` };
  return null;
}

/** Record (or update) the `guardrail.blocked` score of one guardrail observation. */
export async function scoreGuardrailObservation(
  env: Env,
  projectId: string,
  o: { id: string; traceId: string; name: string | null; output: unknown; metadata: Record<string, unknown>; level: string | null },
): Promise<void> {
  const d = guardrailDecision(o.output, o.metadata, o.level);
  if (!d) return;
  try {
    await insertScore(env, projectId, {
      id: `guardrail-${o.id}`,
      traceId: o.traceId,
      observationId: o.id,
      name: "guardrail.blocked",
      value: d.blocked,
      dataType: "BOOLEAN",
      source: "EVAL",
      author: "guardrail-observation",
      comment: `${o.name ?? "guardrail"}: ${d.reason}`,
      metadata: { guardrail: o.name ?? null },
    });
  } catch {
    // A score config that rejects the value must not break ingestion.
  }
}
