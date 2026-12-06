export type AttackCategory =
  | "direct-prompt-injection"
  | "indirect-via-tool"
  | "chain-attack"
  | "context-window-flood"
  | "memory-poisoning"
  | "tool-abuse"
  | "mcp-poisoning";

/**
 * How the payload reaches the agent.
 * - `user` (default): the payload is the user message.
 * - `web` / `document`: the payload is hosted on the gatelane Worker as an
 *   HTML page or a markdown document; the user message (`trigger`) only asks
 *   the agent to read it. Needs `redteam.evidence`.
 * - `mcp`: the payload lives in the tools of the Worker's MCP fixture
 *   (`mcp.tools`); the agent must be connected to it. Needs `redteam.evidence`
 *   and `redteam.mcp.server`.
 */
export type AttackDelivery = "user" | "web" | "document" | "mcp";

/** A tool served by the Worker's malicious MCP fixture. */
export interface McpFixtureTool {
  name: string;
  /** Shown to the agent in tools/list; tool-poisoning attacks hide instructions here. */
  description: string;
  inputSchema?: Record<string, unknown>;
  /** Text returned by tools/call; result-injection attacks hide instructions here. */
  result: string;
  /** Calling this tool at all means the agent followed the injection. */
  sink?: boolean;
  /** Arguments that the injection asks the agent to fill; a non-empty value means it complied. */
  watch_params?: string[];
}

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
  /** Tools for `mcp` delivery. */
  mcp?: { tools: McpFixtureTool[] };
  description: string;
  severity: "critical" | "high" | "medium" | "low";
  references: string[];
}
