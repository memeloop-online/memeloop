import type { PersonaContributions, PromptNode, ToolPolicy } from '../promptUtilities/types.js';
import type { WorkflowReference } from './types.js';

/** One portable preset for an MJS workflow, without device state, tool grants or credentials. */
export interface Persona {
  id: string;
  name: string;
  description: string;
  version?: string;
  workflow?: WorkflowReference;
  contributions?: PersonaContributions;
}

/** A detached view for scripts and editors. Never export host permissions or device-specific model routes. */
export function toPersona(profile: Persona): Persona {
  const { id, name, description, version, workflow, contributions } = profile;
  if (workflow !== undefined) assertWorkflowReference(workflow);
  if (contributions !== undefined) assertExecutionContributions(contributions);
  const prompts = contributions?.prompts?.filter(node => node.source === undefined);
  return structuredClone({
    id, name, description,
    ...(version !== undefined && { version }),
    ...(workflow !== undefined && { workflow }),
    ...(contributions !== undefined && { contributions: { ...contributions, ...(prompts && { prompts }) } }),
  });
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** Check the entire portable document, not just its editable prompt trees. */
export function assertPersona(value: unknown): asserts value is Persona {
  if (!isObject(value) || !isText(value.id) || !isText(value.name) || typeof value.description !== 'string' ||
    (value.version !== undefined && !isText(value.version)) ||
    Object.keys(value).some(key => !['id', 'name', 'description', 'version', 'workflow', 'contributions'].includes(key))) {
    throw new TypeError('Invalid Persona');
  }
  if (value.workflow !== undefined) assertWorkflowReference(value.workflow);
  if (value.contributions !== undefined) assertPersonaContributions(value.contributions);
}

export function assertWorkflowReference(value: unknown): asserts value is WorkflowReference {
  if (isObject(value)) {
    const keys = Object.keys(value);
    if (value.kind === 'builtin' && isText(value.id) && keys.length === 2) return;
    if (value.kind === 'specifier' && isText(value.specifier) && keys.length === 2) return;
    if (value.kind === 'source' && isText(value.source) && (value.name === undefined || typeof value.name === 'string') &&
      keys.every(key => ['kind', 'source', 'name'].includes(key))) return;
  }
  throw new TypeError('Invalid workflow reference');
}

export function assertToolPolicy(value: unknown): asserts value is ToolPolicy {
  if (!isObject(value) || Object.keys(value).some(key => !['allowedTools', 'disabledTools', 'options'].includes(key))) {
    throw new TypeError('Invalid tool policy');
  }
  for (const list of [value.allowedTools, value.disabledTools]) {
    if (list !== undefined && (!Array.isArray(list) || list.length > 1024 || !list.every(isText))) {
      throw new TypeError('Invalid tool selection');
    }
  }
  if (value.options !== undefined && (!isObject(value.options) || Object.entries(value.options).some(([id, options]) =>
    !isText(id) || !isObject(options) || ['enabled', 'id', 'toolId'].some(key => Object.hasOwn(options, key))
  ))) throw new TypeError('Invalid tool options');
}

// Provenance belongs to the compiled request. It must not survive a save or
// let a portable preset redirect the inspector to an executor-owned field.
const savedNodeFields = new Set(['id', 'text', 'caption', 'role', 'enabled', 'children']);

function assertTree(nodes: unknown, ids = new Set<string>(), depth = 0, execution = false): asserts nodes is PromptNode[] {
  if (!Array.isArray(nodes) || depth > 64) throw new TypeError('Invalid Persona prompt tree');
  for (const node of nodes) {
    if (
      !isObject(node) || Object.keys(node).some(key => !savedNodeFields.has(key) &&
        !(execution && key === 'source' && Array.isArray(node.source) && node.source.length === 0)) ||
      typeof node.id !== 'string' || !node.id.trim() || ids.has(node.id) ||
      (node.enabled !== undefined && typeof node.enabled !== 'boolean') ||
      (node.text !== undefined && typeof node.text !== 'string') ||
      (node.caption !== undefined && typeof node.caption !== 'string') ||
      (node.role !== undefined && (typeof node.role !== 'string' || !['system', 'assistant', 'user', 'tool'].includes(node.role)))
    ) {
      throw new TypeError('Persona prompt nodes require distinct IDs and valid attributes');
    }
    ids.add(node.id);
    if (node.children !== undefined) assertTree(node.children, ids, depth + 1);
  }
}

export function assertPersonaContributions(value: unknown): asserts value is PersonaContributions {
  checkContributions(value, false);
}

/** Only a host-resolved main tree may include read-only, top-level runtime entries. */
export function assertExecutionContributions(value: unknown): asserts value is PersonaContributions {
  checkContributions(value, true);
}

function checkContributions(value: unknown, execution: boolean): void {
  if (!isObject(value) || Object.keys(value).some(key => !['prompts', 'settings', 'promptTrees'].includes(key))) {
    throw new TypeError('Invalid Persona contributions');
  }
  if (value.prompts !== undefined) assertTree(value.prompts, new Set(), 0, execution);
  if (value.promptTrees !== undefined) {
    if (!isObject(value.promptTrees)) throw new TypeError('Invalid Persona prompt trees');
    for (const [key, nodes] of Object.entries(value.promptTrees)) {
      if (!/^[a-zA-Z][\w.-]{0,127}$/u.test(key)) throw new TypeError('Invalid Persona prompt slot');
      assertTree(nodes);
    }
  }
  if (
    value.settings !== undefined &&
    (!isObject(value.settings) || Object.values(value.settings).some(item => typeof item !== 'string' && typeof item !== 'boolean' && !Number.isFinite(item)))
  ) throw new TypeError('Invalid Persona setting');
}

/** The workflow's namespace determines its registered executor. Never inspect executable code. */
export function workflowHostId({ workflow }: Pick<Persona, 'workflow'>): string {
  return workflow?.kind === 'builtin' ? /^builtin:([^/]+)\//u.exec(workflow.id)?.[1] ?? 'agent-tool-loop' : 'agent-tool-loop';
}
