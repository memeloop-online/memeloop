/**
 * Registers Node-specific tools (moved from memeloop core builtins).
 *
 * Workspace-bound operations (including file-search and file-find) belong to registerFileTools.
 */
import { LSP_TOOL_ID, lspConfigSchema, lspImpl } from './lsp.js';
import { disposeOwnedToolRegistrations, type OwnedToolRegistry } from './ownedToolRegistry.js';
import { WEB_SEARCH_TOOL_ID, webSearchConfigSchema, webSearchImpl } from './webSearch.js';

export function registerCoreNodeTools(registry: OwnedToolRegistry): () => void {
  const cleanups: Array<() => boolean> = [];
  try {
    cleanups.push(registry.registerOwnedTool(
      WEB_SEARCH_TOOL_ID,
      (arguments_: Record<string, unknown>, invocation?: { signal?: AbortSignal }) => webSearchImpl(arguments_, invocation?.signal),
      webSearchConfigSchema,
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      LSP_TOOL_ID,
      (arguments_: Record<string, unknown>, invocation?: { signal?: AbortSignal }) => lspImpl(arguments_, invocation?.signal),
      lspConfigSchema,
      'read',
    ));
  } catch (error) {
    disposeOwnedToolRegistrations(cleanups);
    throw error;
  }
  return () => {
    disposeOwnedToolRegistrations(cleanups);
  };
}
