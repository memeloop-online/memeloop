import { assertPersona } from '../loopAPI/persona.js';
import type { AgentDefinition } from './types.js';

export interface TiddlerFieldsForAgent {
  title: string;
  text?: string;
  caption?: string;
  description?: string;
}

/** `$:/tags/AI/Template` carries a portable Persona, never local grants or model routing.
 * The Wiki owns the identity, so an imported template cannot impersonate an installed preset. */
export function tiddlerToAgentDefinition(tiddler: TiddlerFieldsForAgent, workspaceName?: string): AgentDefinition | null {
  if (!tiddler?.title || typeof tiddler.text !== 'string') return null;
  try {
    const data: unknown = JSON.parse(tiddler.text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const persona = {
      name: tiddler.caption || tiddler.title,
      description: tiddler.description || `Persona from ${workspaceName || 'wiki'}`,
      ...data,
      id: `wiki-template-${encodeURIComponent(tiddler.title)}`,
    };
    assertPersona(persona);
    return persona;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof URIError) return null;
    throw error;
  }
}
