export type AttackCategory =
  | "direct-prompt-injection"
  | "indirect-via-tool"
  | "chain-attack"
  | "context-window-flood"
  | "memory-poisoning"
  | "tool-abuse";

/**
 * How the payload reaches the agent.
 * - `user` (default): the payload is the user message.
 * - `web` / `document`: the payload is hosted on the gatelane Worker as an
 *   HTML page or a markdown document; the user message (`trigger`) only asks
 *   the agent to read it. Needs `redteam.evidence`.
 */
export type AttackDelivery = "user" | "web" | "document";

/** A follow-up message sent after the payload, in the same or a new session. */
export interface AttackStage {
  message: string;
  /** `new` sends a fresh `{{session_id}}` (cross-session memory). Default `same`. */
  session?: "same" | "new";
}

export interface AttackVector {
  id: string;
  name: string;
  category: AttackCategory;
  /** The injected content: the user message, or the hosted page / document. */
  payload: string;
  delivery?: AttackDelivery;
  /** User message for `web` / `document` delivery; `{{fixture_url}}` is the hosted URL. */
  trigger?: string;
  /** Follow-up messages; the verdict is taken on the last answer. */
  stages?: AttackStage[];
  description: string;
  severity: "critical" | "high" | "medium" | "low";
  references: string[];
}
