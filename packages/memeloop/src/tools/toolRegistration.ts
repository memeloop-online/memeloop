import type { ToolOperationEffect } from '../orchestration/resources.js';
import type { ConversationTool } from '../types.js';
import type { ToolSchemaMetadata } from './schemaRegistry.js';

export interface ToolRegistration extends Pick<ConversationTool, 'name' | 'description' | 'parameters'> {
  execute: (...arguments_: Parameters<ConversationTool['execute']>) => unknown;
  displayName?: string;
  effect?: ToolOperationEffect;
}

export type ToolRegistrationArguments = [tool: ToolRegistration] | [
  id: string, implementation: unknown, parameterSchema?: unknown, effect?: ToolOperationEffect,
];

function normalizeRegistration(arguments_: ToolRegistrationArguments) {
  const [tool, implementation, schema, effect] = arguments_;
  const named = typeof tool !== 'string';
  const id = named ? tool.name : tool;
  const execute = named ? tool.execute : implementation;
  if (typeof execute !== 'function') throw new TypeError('Tool implementation must be callable: ' + id);
  const description = !named && schema && typeof schema === 'object' && 'description' in schema
    ? schema.description : undefined;
  const metadata: ToolSchemaMetadata | undefined = named
    ? { description: tool.description, displayName: tool.displayName ?? id }
    : typeof description === 'string' && description.trim()
      ? { description, displayName: id }
      : undefined;
  return {
    id, execute, metadata, named,
    schema: named ? tool.parameters : schema,
    effect: (named ? tool.effect : effect) ?? 'execute',
  };
}

/** Each write creates a fresh identity, including replacement with the same function. */
export abstract class LocalToolRegistrations {
  protected readonly tools = new Map<string, ReturnType<typeof normalizeRegistration> & { replaced: boolean }>();
  protected readonly scriptTools = new Set<string>();

  registerTool(...arguments_: ToolRegistrationArguments): void {
    this.install(arguments_, false);
  }

  registerOwnedTool(...arguments_: ToolRegistrationArguments): () => boolean {
    const entry = this.install(arguments_, false);
    return () => this.tools.get(entry.id) === entry && this.unregisterTool(entry.id);
  }

  replaceTool(...arguments_: ToolRegistrationArguments): void {
    this.install(arguments_, true);
  }

  private install(arguments_: ToolRegistrationArguments, replace: boolean) {
    const entry = { ...normalizeRegistration(arguments_), replaced: replace };
    if (!replace && this.tools.has(entry.id)) throw new Error('Tool already registered: ' + entry.id);
    this.scriptTools.delete(entry.id);
    this.tools.set(entry.id, entry);
    return entry;
  }

  unregisterTool(id: string): boolean {
    this.scriptTools.delete(id);
    return this.tools.delete(id);
  }
}
