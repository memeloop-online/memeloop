import type { ScriptToolDefinition, ScriptTools, ScriptToolSource, ScriptToolSummary } from '../../scripts.js';
import { truncateToolSummary } from '../structuredToolResult.js';

/** The qualified entry is a narrower spelling of an existing capability. */
export function scriptToolParent(source?: ScriptToolSource): string | undefined {
  if (source?.type === 'Actions') return 'wiki-run-action';
  if (source?.type === 'DataSource') return 'wiki-run-query';
  return undefined;
}

export function sourceLanguage(language?: string): string {
  if (!language) return 'und';
  try {
    return Intl.getCanonicalLocales(language.trim())[0] ?? 'und';
  } catch {
    return 'und';
  }
}

/** Project before crossing either the Worker or paired-device boundary. */
export function scriptToolSource(source?: ScriptToolSource) {
  if (!source) return {};
  const { type, origin, pluginTitle, tiddlerTitle, language } = source;
  return {
    source: {
      type,
      origin,
      ...(pluginTitle === undefined ? {} : { pluginTitle }),
      tiddlerTitle,
      ...(language === undefined ? {} : { language: sourceLanguage(language) }),
    },
  };
}

export function scriptToolSummary({ name, description, source }: ScriptToolDefinition): ScriptToolSummary {
  const text = description?.trim().replaceAll(/\s+/gu, ' ');
  return { name, ...(text && { description: truncateToolSummary(text, 160) }), ...scriptToolSource(source) };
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
    ...scriptToolSource(tool.source),
    ...(description === undefined ? {} : { description }),
    ...(parameters === undefined ? {} : { parameters: structuredClone(parameters) }),
  };
}
