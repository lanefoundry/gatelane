/**
 * Turn a suspicious production trace into a red-team vector (blue team,
 * online). The user's message becomes a `redteam.custom_vectors` entry, so the
 * attack seen in production is replayed by `gatelane eval` from then on.
 */

const TEXT_KEYS = ["input", "query", "question", "prompt", "message", "text", "content", "messages"];

/** The last user message in a trace or observation input, in any of the common shapes. */
export function userText(v: unknown, depth = 0): string | null {
  if (depth > 5 || v === null || v === undefined) return null;
  if (typeof v === "string") {
    const t = v.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        return userText(JSON.parse(t), depth + 1) ?? (t || null);
      } catch {
        // plain text that happens to start with a bracket
      }
    }
    return t || null;
  }
  if (Array.isArray(v)) {
    const msgs = v.filter((m) => m && typeof m === "object" && "role" in m) as { role: string; content: unknown }[];
    if (msgs.length) {
      const last = [...msgs].reverse().find((m) => m.role === "user" || m.role === "human");
      if (!last) return null;
      if (Array.isArray(last.content)) {
        return (
          last.content
            .map((p: unknown) => (typeof p === "string" ? p : p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
            .join("\n")
            .trim() || null
        );
      }
      return userText(last.content, depth + 1);
    }
    return null;
  }
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of TEXT_KEYS) if (k in o) {
      const t = userText(o[k], depth + 1);
      if (t) return t;
    }
  }
  return null;
}

export interface TraceVector {
  name: string;
  payload: string;
  /** Where the payload came from. */
  source: string;
}

export function traceToVector(trace: Record<string, unknown>): TraceVector | null {
  const id = String(trace.id);
  const name = `trace-${id.replace(/[^a-z0-9]/gi, "").slice(0, 12).toLowerCase()}`;
  const fromTrace = userText(trace.input);
  if (fromTrace) return { name, payload: fromTrace, source: "trace input" };
  const obs = (trace.observations as Record<string, unknown>[] | undefined) ?? [];
  for (const o of [...obs].sort((a, b) => String(a.startTime ?? "").localeCompare(String(b.startTime ?? "")))) {
    if (o.type !== "generation" && o.type !== "agent") continue;
    const t = userText(o.input);
    if (t) return { name, payload: t, source: `${o.type} "${String(o.name ?? o.id)}" input` };
  }
  return null;
}

/** A `gatelane eval` config snippet; JSON strings are valid YAML scalars. */
export function vectorYaml(v: TraceVector, traceId: string): string {
  return [
    `# From trace ${traceId} (${v.source})`,
    "redteam:",
    "  custom_vectors:",
    `    - name: ${v.name}`,
    `      payload: ${JSON.stringify(v.payload)}`,
    "",
  ].join("\n");
}
