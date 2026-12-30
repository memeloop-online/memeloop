import { LocalToolRegistrations, type IToolRegistry, type PromptConcatTool, type ToolOperationEffect } from 'memeloop';
import type { ToolPermissionConfig } from '../config.js';

/**
 * Simple Map-based tool registry. Optionally wraps another registry with allowlist/blocklist.
 */
export class ToolRegistry extends LocalToolRegistrations implements IToolRegistry {
  private readonly promptPlugins = new Map<string, PromptConcatTool>();
  private permission: ToolPermissionConfig | undefined;

  constructor(permission?: ToolPermissionConfig) {
    super();
    this.permission = permission;
  }

  getPromptPlugins(): Map<string, PromptConcatTool> {
    return this.promptPlugins;
  }

  canCallFromScript(id: string): boolean {
    return this.scriptTools.has(id) && this.getTool(id) !== undefined;
  }

  setToolScriptAccess(id: string, allowed: boolean): void {
    if (!this.tools.has(id)) throw new Error(`Tool is not registered: ${id}`);
    if (allowed) this.scriptTools.add(id);
    else this.scriptTools.delete(id);
  }

  hasTool(id: string): boolean {
    return this.tools.has(id);
  }

  override unregisterTool(id: string): boolean {
    this.promptPlugins.delete(id);
    return super.unregisterTool(id);
  }

  getToolMetadata(id: string) {
    return this.permits(id) ? this.tools.get(id)?.metadata : undefined;
  }

  getToolParameterSchema(id: string): unknown {
    return this.tools.get(id)?.schema;
  }

  getToolEffect(id: string): ToolOperationEffect | undefined {
    return this.tools.get(id)?.effect;
  }

  getTool(id: string): unknown {
    return this.permits(id) ? this.tools.get(id)?.execute : undefined;
  }

  listTools(): string[] {
    return [...this.tools.keys()].filter(id => this.permits(id));
  }

  /** Include special loop executors (e.g. run-tool-script) that can dispatch without getTool(). */
  deniedToolIds(): string[] {
    return this.permission ? [...this.tools.keys()].filter(id => !this.permits(id)) : [];
  }

  /** Apply the same host allowlist/blocklist before advertising per-conversation tools. */
  permits(id: string): boolean {
    const { allowlist, blocklist } = this.permission ?? {};
    return !blocklist?.includes(id) && (allowlist === undefined || allowlist.includes(id));
  }
}
