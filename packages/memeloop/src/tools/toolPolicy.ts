import type { ToolPolicy } from '../promptUtilities/types.js';
import type { WorkflowContext } from '../types.js';
import type { ToolApprovalConfig } from './types.js';

type ToolNames = Pick<WorkflowContext['tools'], 'getToolCallNames'>;

/** Reserve lookalike spellings together for conflicts and denials only.
 * Never use this key for registration, positive authorization or dispatch. */
export function toolCollisionKey(name: string): string {
  // Qualified Wiki titles are opaque and case-sensitive. Neither the host
  // nor RPC accepts a camel alias for a tiddler, even for permission checks.
  if (/^wiki:(?:action|query)[:#]/u.test(name)) return name;
  return name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

// A scoped registry must not advertise hidden group members. Retain their
// names privately for enforcement, including later per-turn exclusions.
const scopes = new WeakMap<object, { disabled: ReadonlySet<string>; names: ToolNames }>();

export function bindToolExclusions(facade: object, disabled: ReadonlySet<string>, names: ToolNames): void {
  scopes.set(facade, { disabled, names });
}

/** Resolve exclusions before exposing a schema, guide, hook or executable call. */
export function disabledToolNames(policy?: ToolPolicy, tools?: ToolNames): Set<string> {
  const scope = tools && scopes.get(tools);
  const names = scope?.names ?? tools;
  const disabled = new Set(policy?.disabledTools);
  for (const id of [...disabled]) {
    disabled.add(toolCollisionKey(id));
    for (const member of names?.getToolCallNames?.(id) ?? []) {
      disabled.add(member);
      disabled.add(toolCollisionKey(member));
    }
  }
  for (const name of scope?.disabled ?? []) disabled.add(name);
  return disabled;
}

export function isToolDisabled(disabled: ReadonlySet<string>, name: string): boolean {
  return disabled.has(name) || disabled.has(toolCollisionKey(name));
}

/** Only this transient hook binding has an ID; the option map is the source of truth. */
export interface ToolHookBinding {
  toolId: string;
  approval?: ToolApprovalConfig;
  [key: string]: unknown;
}

export function toolHookBinding(policy: ToolPolicy | undefined, toolId: string): ToolHookBinding | undefined {
  if (!policy?.options || !Object.hasOwn(policy.options, toolId)) return;
  const parameters = policy.options[toolId];
  return { ...parameters, toolId };
}
