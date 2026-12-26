import type { PromptPluginConfig, ToolPolicy } from '../promptUtilities/types.js';
import type { WorkflowContext } from '../types.js';
import type { ToolApprovalConfig } from './types.js';

/** Registry dispatch also accepts kebab-case spellings of camel-case names. */
export function registryFallbackName(name: string): string {
  return name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

/** Resolve exclusions before exposing a schema, guide, hook or executable call. */
export function disabledToolNames(policy?: ToolPolicy, tools?: Pick<WorkflowContext['tools'], 'getToolCallNames'>): Set<string> {
  const disabled = new Set(policy?.disabledTools);
  for (const id of policy?.disabledTools ?? []) disabled.add(registryFallbackName(id));
  for (const id of [...disabled]) {
    for (const alias of tools?.getToolCallNames?.(id) ?? []) {
      disabled.add(alias);
      disabled.add(registryFallbackName(alias));
    }
  }
  return disabled;
}

export function isToolDisabled(disabled: ReadonlySet<string>, name: string): boolean {
  return disabled.has(name) || disabled.has(registryFallbackName(name));
}

/** Only this transient hook binding has an ID; the option map is the source of truth. */
export type ToolHookBinding = PromptPluginConfig & { approval?: ToolApprovalConfig };

export function toolHookBinding(policy: ToolPolicy | undefined, toolId: string): ToolHookBinding | undefined {
  if (!policy?.options || !Object.hasOwn(policy.options, toolId)) return;
  const parameters = policy.options[toolId];
  return { ...parameters, id: toolId, toolId };
}
