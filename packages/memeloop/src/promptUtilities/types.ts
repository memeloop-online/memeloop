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

/** Executor-owned tool selection and parameters. A portable preset cannot issue grants. */
export interface ToolPolicy {
  /** Tools explicitly selected for native disclosure. */
  allowedTools?: string[];
  /** Exclusions take precedence over native and script discovery and execution. */
  disabledTools?: string[];
  /** Parameters by registered tool ID, without plugin wrappers or enablement flags. */
  options?: Record<string, Record<string, unknown>>;
}

/** Inputs to the compiler; only contributions are portable. */
export interface PromptSource {
  contributions?: PersonaContributions;
  workflowInputs?: Readonly<Record<string, string>>;
  toolPolicy?: ToolPolicy;
}
