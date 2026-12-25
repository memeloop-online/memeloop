/**
 * Built-in Loop Profiles.
 *
 * A persona supplies the editable prompt. The selected MJS describes how
 * tools are discovered; a host need not implement any particular tool.
 */

import type { LoopRegistry } from '../loopAPI/registry.js';
import type { LoopProfile } from '../loopAPI/types.js';
import { normalizeWorkflowProfile, type Persona, workflowHostId } from '../loopAPI/workflowProfile.js';
import { flattenPrompts } from '../promptUtilities/promptConcat.js';
import { builtinProfileSources } from './builtinProfileSources.js';

const builtinNames = ['general-assistant', 'code-assistant', 'frontend-ui-ux', 'git-master', 'playwright'];

function loadPersona(name: string): Persona {
  const source = builtinProfileSources[name];
  if (!source) {
    throw new Error(`Builtin profile not found: ${name}`);
  }
  return JSON.parse(source) as Persona;
}

/** Fresh editable presets in public display order, without storage or host projections. */
export function getBuiltinPersonas(): Persona[] {
  return builtinNames.map(loadPersona);
}

/** Older hosts also need the loop selector and a plain system string. */
function toLoopProfile(persona: Persona): LoopProfile {
  const profile = normalizeWorkflowProfile(persona);
  const systemPrompt = flattenPrompts(profile.agentFrameworkConfig?.prompts ?? [])
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n\n');
  return { ...profile, loopId: workflowHostId(persona), systemPrompt };
}

export function getBuiltinLoopProfiles(): LoopProfile[] {
  return getBuiltinPersonas().map(toLoopProfile);
}

/** Get a built-in Loop Profile by id. */
export function getBuiltinLoopProfile(id: string): LoopProfile | undefined {
  const name = builtinNames.find(candidate => `memeloop:${candidate}` === id);
  return name === undefined ? undefined : toLoopProfile(loadPersona(name));
}

/** Register bundled profiles with the supplied loop registry. */
export function registerBuiltinLoopProfiles(registry: LoopRegistry): void {
  for (const profile of getBuiltinLoopProfiles()) {
    registry.registerProfile(profile);
  }
}
