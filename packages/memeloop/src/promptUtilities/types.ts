export interface PromptNode {
  id: string;
  text?: string;
  /** TidGi IPrompt 兼容 */
  caption?: string;
  role?: 'system' | 'user' | 'assistant' | 'tool';
  enabled?: boolean;
  children?: PromptNode[];
  /** UI 溯源，可选 */
  source?: unknown;
}

/** 与 TidGi `IPrompt` 对齐的别名 */
export type IPrompt = PromptNode;

export interface PromptPluginConfig {
  id: string;
  toolId: string;
  enabled?: boolean;
  /** defineTool：`approval`（mode / allowPatterns / denyPatterns）等，类型见 `tools/types` */
  [key: string]: unknown;
}

/** Saved values belonging to a Persona. Workflows need not use a prompt. */
export interface PersonaContributions {
  prompts?: PromptNode[];
  /** Values are resolved against the selected MJS's settings declaration. */
  settings?: Readonly<Record<string, string | boolean | number>>;
  /** Additional prompt trees included only where the workflow requests them. */
  promptTrees?: Readonly<Record<string, PromptNode[]>>;
}

/** Storage projection for existing conversation stores and prompt plugins.
 * Tool policy and per-chat inputs are not part of a portable Persona. */
export interface AgentFrameworkConfig extends PersonaContributions {
  /** User exclusions, applied to discovery and dispatch, never to stored history. */
  disabledTools?: string[];
  prompts: PromptNode[];
  plugins: PromptPluginConfig[];
  /** Conversation values indexed by the workflow's declared text input IDs. */
  workflowInputs?: Readonly<Record<string, string>>;
}

export interface AgentPromptDescription {
  contributions?: PersonaContributions;
  agentFrameworkConfig?: AgentFrameworkConfig;
}
