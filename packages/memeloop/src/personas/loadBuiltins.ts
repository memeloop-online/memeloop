/**
 * Built-in Personas.
 *
 * A persona supplies the editable prompt. The selected MJS describes how
 * tools are discovered; a host need not implement any particular tool.
 */

import type { LoopRegistry } from '../loopAPI/registry.js';
import { assertPersona, type Persona } from '../loopAPI/persona.js';
import { builtinPersonaSources } from './builtinPersonaSources.js';

const builtinNames = ['general-assistant', 'code-assistant', 'frontend-ui-ux', 'git-master', 'playwright'];

function loadPersona(name: string): Persona {
  const source = builtinPersonaSources[name];
  if (!source) {
    throw new Error(`Builtin Persona not found: ${name}`);
  }
  const persona: unknown = JSON.parse(source);
  assertPersona(persona);
  return persona;
}

/** Fresh editable presets in public display order, without storage or host projections. */
export function getBuiltinPersonas(): Persona[] {
  return builtinNames.map(loadPersona);
}

/** Get a built-in Persona by id. */
export function getBuiltinPersona(id: string): Persona | undefined {
  const name = builtinNames.find(candidate => `memeloop:${candidate}` === id);
  return name === undefined ? undefined : loadPersona(name);
}

/** Register bundled profiles with the supplied loop registry. */
export function registerBuiltinPersonas(registry: LoopRegistry): void {
  for (const profile of getBuiltinPersonas()) {
    registry.registerProfile(profile);
  }
}
