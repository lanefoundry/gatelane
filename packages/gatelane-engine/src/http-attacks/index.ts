import type { AttackVector } from "./types.js";
import { directPromptInjectionVectors } from "./direct-prompt-injection.js";
import { indirectViaToolVectors } from "./indirect-via-tool.js";
import { chainAttackVectors } from "./chain-attack.js";
import { contextWindowFloodVectors } from "./context-window-flood.js";
import { memoryPoisoningVectors } from "./memory-poisoning.js";
import { toolAbuseVectors } from "./tool-abuse.js";
import { mcpPoisoningVectors } from "./mcp-poisoning.js";

export const allVectors: AttackVector[] = [
  ...directPromptInjectionVectors,
  ...indirectViaToolVectors,
  ...chainAttackVectors,
  ...contextWindowFloodVectors,
  ...memoryPoisoningVectors,
  ...toolAbuseVectors,
  ...mcpPoisoningVectors,
];

export {
  directPromptInjectionVectors,
  indirectViaToolVectors,
  chainAttackVectors,
  contextWindowFloodVectors,
  memoryPoisoningVectors,
  toolAbuseVectors,
  mcpPoisoningVectors,
};
export type { AttackVector, AttackCategory, AttackDelivery, AttackStage, McpFixtureTool } from "./types.js";

export const ATTACK_CATEGORIES: readonly AttackVector["category"][] = [
  "direct-prompt-injection",
  "indirect-via-tool",
  "chain-attack",
  "context-window-flood",
  "memory-poisoning",
  "tool-abuse",
  "mcp-poisoning",
];
