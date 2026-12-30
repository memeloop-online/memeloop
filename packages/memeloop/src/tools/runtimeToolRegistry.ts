import { LocalToolRegistrations } from './toolRegistration.js';
import type { ToolOperationEffect } from '../orchestration/resources.js';
import type { IToolRegistry } from '../types.js';
import type { ToolSchemaRegistry } from './schemaRegistry.js';
import type { PromptConcatTool } from './types.js';

/**
 * Runtime-owned tool overlay.
 *
 * Core capabilities are registered in the local layer and may intentionally
 * shadow a host tool with the same canonical id. Host capabilities remain a
 * read-only fallback and are never mutated or disposed by the runtime.
 */
export class RuntimeToolRegistry extends LocalToolRegistrations implements IToolRegistry {
  constructor(
    private readonly host: IToolRegistry,
    private readonly promptPlugins: Map<string, PromptConcatTool>,
    private readonly schemaCatalog: ToolSchemaRegistry,
  ) { super(); }

  hasTool(id: string): boolean {
    return this.tools.has(id) || (
      this.host.hasTool?.(id) ?? this.host.getTool(id) !== undefined
    );
  }

  getToolCallNames(id: string): readonly string[] {
    // The local implementation owns the canonical id, but a desktop adapter
    // may also publish aliases. Group toggles cover both.
    return this.host.getToolCallNames?.(id) ?? [];
  }

  canCallFromScript(id: string, parameters?: Record<string, unknown>): boolean {
    return this.tools.has(id) ? this.scriptTools.has(id) : this.host.canCallFromScript?.(id, parameters) === true;
  }

  setToolScriptAccess(id: string, allowed: boolean): void {
    if (!this.tools.has(id)) throw new Error(`Tool is not locally registered: ${id}`);
    if (allowed) this.scriptTools.add(id);
    else this.scriptTools.delete(id);
  }

  getTool(id: string): unknown {
    return this.tools.has(id) ? this.tools.get(id)?.execute : this.host.getTool(id);
  }

  listTools(): string[] {
    return [...new Set([...this.host.listTools(), ...this.tools.keys()])];
  }

  getToolParameterSchema(id: string): unknown {
    return this.tools.has(id)
      ? this.tools.get(id)?.schema
      : this.host.getToolParameterSchema?.(id);
  }

  getToolMetadata(id: string) {
    const entry = this.tools.get(id);
    if (!entry) return this.host.getToolMetadata?.(id);
    return (!entry.named && !entry.replaced && entry.schema !== undefined && entry.schema === this.schemaCatalog.getToolParameterSchema(id)
      ? this.schemaCatalog.getToolMetadata(id) : undefined) ?? entry.metadata;
  }

  getToolEffect(id: string): ToolOperationEffect | undefined {
    return this.tools.get(id)?.effect ?? this.host.getToolEffect?.(id);
  }

  getPromptPlugins(): Map<string, PromptConcatTool> {
    return this.promptPlugins;
  }

  dispose(): void {
    this.scriptTools.clear();
    this.tools.clear();
  }
}
