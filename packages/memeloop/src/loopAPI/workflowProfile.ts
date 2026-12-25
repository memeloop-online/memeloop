import type { AgentFrameworkConfig, AgentPromptDescription, PersonaContributions, PromptNode } from '../promptUtilities/types.js';
import type { LoopProfile, LoopProfileScriptReference } from './types.js';

/** One portable preset for an MJS workflow, without device state, tool grants or credentials. */
export type Persona = Pick<LoopProfile, 'id' | 'name' | 'description' | 'version'> & {
  scriptReference: LoopProfileScriptReference;
  contributions: PersonaContributions;
};

/** A detached view for scripts and editors. Never export host permissions or device-specific model routes. */
export function toPersona(profile: LoopProfile): Persona {
  const { id, name, description, version, scriptReference } = profile;
  if (!scriptReference) throw new TypeError('A portable Persona requires an explicit workflow scriptReference');
  const saved = normalizeWorkflowProfile(profile).agentFrameworkConfig;
  const prompts = saved?.prompts ?? (profile.systemPrompt ? [{ id: 'system', text: profile.systemPrompt }] : []);
  const contributions = {
    prompts,
    ...(saved?.settings && { settings: saved.settings }),
    ...(saved?.promptTrees && { promptTrees: saved.promptTrees }),
  };
  assertPersonaContributions(contributions);
  return structuredClone({ id, name, description, ...(version !== undefined && { version }), scriptReference, contributions });
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function assertTree(nodes: unknown, ids = new Set<string>(), depth = 0): asserts nodes is PromptNode[] {
  if (!Array.isArray(nodes) || depth > 64) throw new TypeError('Invalid Persona prompt tree');
  for (const node of nodes) {
    if (
      !isObject(node) || typeof node.id !== 'string' || !node.id.trim() || ids.has(node.id) ||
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
  if (!isObject(value) || Object.keys(value).some(key => !['prompts', 'settings', 'promptTrees'].includes(key))) {
    throw new TypeError('Invalid Persona contributions');
  }
  if (value.prompts !== undefined) assertTree(value.prompts);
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

/** The bundled module namespace identifies its host. Legacy/custom registrations
 * may carry a registry key; it is never inferred from executable source text. */
export function workflowHostId(profile: { scriptReference?: LoopProfileScriptReference; loopId?: string }): string {
  if (profile.loopId) return profile.loopId;
  const script = profile.scriptReference;
  return script?.kind === 'builtin' && script.id.startsWith('builtin:agent-agent-loop/') ? 'agent-agent-loop' : 'agent-tool-loop';
}

/** One compatibility boundary for persisted profiles and older host adapters.
 * Never merge a stale alias into an edited configuration or create two copies. */
export function normalizeWorkflowProfile<T extends AgentPromptDescription>(
  profile: T,
): Omit<T, 'contributions'> & { agentFrameworkConfig?: AgentFrameworkConfig } {
  if (profile.contributions === undefined) return profile;
  if (profile.agentFrameworkConfig !== undefined) throw new TypeError('Provide only Persona contributions, not both configuration fields');
  const { contributions, ...fields } = profile;
  assertPersonaContributions(contributions);
  const { prompts = [], settings, promptTrees } = contributions;
  return {
    ...fields,
    agentFrameworkConfig: { prompts, plugins: [], ...(settings && { settings }), ...(promptTrees && { promptTrees }) },
  };
}
