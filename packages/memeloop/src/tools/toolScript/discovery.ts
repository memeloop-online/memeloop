import type { ScriptToolDefinition, ScriptTools, ScriptToolSummary } from '../../scripts.js';
import { truncateToolSummary } from '../structuredToolResult.js';

/** Project before crossing either the Worker or paired-device boundary. */
export function scriptToolSummary({ name, description }: ScriptToolDefinition): ScriptToolSummary {
  const text = description?.trim().replaceAll(/\s+/gu, ' ');
  return text ? { name, description: truncateToolSummary(text, 160) } : { name };
}

export function findScriptTool(host: ScriptTools, name: string): ScriptToolDefinition | undefined {
  const tool = host.get ? host.get(name) : host.list().find(entry => entry.name === name);
  return tool?.name === name ? tool : undefined;
}

/** Only enrich an authorized entry. A remote lookup cannot substitute a different tool. */
export async function describeScriptTool(host: ScriptTools, tool: ScriptToolDefinition, signal: AbortSignal): Promise<ScriptToolDefinition> {
  const { name } = tool;
  const definition = host.describe ? await host.describe(name, signal) : tool;
  signal.throwIfAborted();
  if (definition?.name !== name) throw new Error(`Unknown script tool: ${name}`);
  const { description, parameters } = definition;
  return {
    name,
    ...(description === undefined ? {} : { description }),
    ...(parameters === undefined ? {} : { parameters: structuredClone(parameters) }),
  };
}
