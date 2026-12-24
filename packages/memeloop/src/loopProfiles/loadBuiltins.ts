/**
 * Built-in Loop Profiles.
 *
 * A persona supplies the editable prompt. The selected MJS describes how
 * tools are discovered; a host need not implement any particular tool.
 */

import type { LoopRegistry } from '../loopAPI/registry.js';
import type { LoopProfile } from '../loopAPI/types.js';
import { flattenPrompts } from '../promptUtilities/promptConcat.js';
import { builtinProfileSources } from './builtinProfileSources.js';

function loadProfile(name: string): LoopProfile {
  const source = builtinProfileSources[name];
  if (!source) {
    throw new Error(`Builtin profile not found: ${name}`);
  }
  const profile = JSON.parse(source) as LoopProfile;
  // Older hosts require a plain string. The template remains the only source.
  profile.systemPrompt = flattenPrompts(profile.agentFrameworkConfig?.prompts ?? [])
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n\n');
  return profile;
}

/** Get all built-in Loop Profiles. */
export function getBuiltinLoopProfiles(): LoopProfile[] {
  return [
    loadProfile('general-assistant'),
    loadProfile('code-assistant'),
    loadProfile('frontend-ui-ux'),
    loadProfile('git-master'),
    loadProfile('playwright'),
  ];
}

/** Get a built-in Loop Profile by id. */
export function getBuiltinLoopProfile(id: string): LoopProfile | undefined {
  return getBuiltinLoopProfiles().find((p) => p.id === id);
}

/** Register bundled profiles with the supplied loop registry. */
export function registerBuiltinLoopProfiles(registry: LoopRegistry): void {
  for (const profile of getBuiltinLoopProfiles()) {
    registry.registerProfile(profile);
  }
}
