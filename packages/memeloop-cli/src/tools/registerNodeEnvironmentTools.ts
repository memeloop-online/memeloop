import type { BackgroundTaskService, FullAgentStorage, IToolRegistry } from 'memeloop';
import path from 'node:path';

import type { IWikiManager } from '../knowledge/wikiManager.js';
import { ToolRegistry } from '../runtime/toolRegistry.js';
import type { SQLiteAgentStorage } from '../storage/sqliteStorage.js';
import type { ITerminalSessionManager } from '../terminal/index.js';
import { registerConversationTools } from './conversationSettings.js';
import { registerFileTools } from './fileSystem.js';
import { registerGenericNodeTools } from './genericNodeTools.js';
import { type InvokeEnvironmentTool, requireOwnedToolRegistry } from './ownedToolRegistry.js';
import { registerCoreNodeTools } from './registerCoreNodeTools.js';
import { registerScreenshotTool } from './screenshot.js';
import { registerTerminalTools } from './terminal.js';
import { registerVscodeTools } from './vscodeCli.js';
import { registerWikiTools } from './wikiTools.js';

/**
 * Registers memeloop-cli environment tools (file / wiki / terminal / generic / optional VS Code CLI)
 * on an ownership-aware tool registry. Used by `createNodeRuntime` and by TidGi-Desktop's MemeLoop worker embed.
 */
export interface RegisterNodeEnvironmentToolsOptions {
  /** Stable, globally unique identity for every cross-device resource reference. */
  nodeId: string;
  /** CLI registries opt in their own environment tools. Embedders keep their existing grants. */
  scriptAccess?: 'trusted' | 'disabled' | 'host';
  /** Bind dispatch to the current requester and run lifetime. */
  invoke?: InvokeEnvironmentTool;
  /** When set, registers `terminal-*` tools. */
  terminalManager?: ITerminalSessionManager;
  backgroundTasks?: BackgroundTaskService;
  /** Root for `file-*` tools; defaults to `process.cwd()`. */
  fileBaseDir?: string;
  /** When set, registers `knowledge.*` / wiki-backed tools for this manager. */
  wikiManager?: IWikiManager;
  /** First argument to `registerWikiTools` (e.g. `"default"`). */
  wikiDefaultId?: string;
  /** Only allow this access to the host-selected default; omitted for legacy manager-only embeds. */
  wikiAccess?: 'read' | 'trusted';
  /**
   * CLI node enables VS Code CLI tools; Electron worker usually sets `false` (no `code` in PATH semantics).
   * @default true
   */
  includeVscodeCli?: boolean;
  /** Terminal persistence and, only when supported, atomic current-conversation naming. */
  storage?: FullAgentStorage & Partial<Pick<SQLiteAgentStorage, 'updateConversationFromTool'>>;
  /** For `terminal-start` interactive mode (host UI / IM bridge). */
  terminalAskQuestion?: (question: string, signal?: AbortSignal) => Promise<string>;
}

export function registerNodeEnvironmentTools(
  registry: IToolRegistry,
  options: RegisterNodeEnvironmentToolsOptions,
): () => void {
  if (!options.nodeId.trim()) {
    throw new Error('registerNodeEnvironmentTools requires a stable nodeId');
  }
  const ownedRegistry = requireOwnedToolRegistry(
    registry,
    options.scriptAccess ?? (registry instanceof ToolRegistry ? 'trusted' : 'host'),
    options.invoke,
  );
  const additionalCleanup: Array<() => void> = [];
  let cleaned = false;
  const disposeRegistrations = (): void => {
    if (cleaned) return;
    cleaned = true;
    const errors: unknown[] = [];
    for (const cleanup of additionalCleanup.reverse()) {
      try {
        cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Node environment tool cleanup failed');
    }
  };
  try {
    // Workspace operations and managed processes bind separately to their host resources.
    additionalCleanup.push(registerCoreNodeTools(ownedRegistry));

    const fileBase = path.resolve(options.fileBaseDir ?? process.cwd());
    const defaults = { folder: fileBase, ...(options.wikiManager && { wiki: options.wikiDefaultId ?? 'default' }) };
    const resolveFolder = async (conversationId?: string) => {
      const folder = conversationId && (await options.storage?.getConversationMeta(conversationId))?.folder;
      return folder && folder.nodeId === options.nodeId ? folder.path : fileBase;
    };
    if (options.storage) {
      registerConversationTools(ownedRegistry, options.nodeId, options.storage, defaults, additionalCleanup, resolveFolder);
    }
    if (options.terminalManager) {
      additionalCleanup.push(registerTerminalTools(ownedRegistry, options.terminalManager, {
        backgroundTasks: options.backgroundTasks,
        storage: options.storage,
        nodeId: options.nodeId,
        askQuestion: options.terminalAskQuestion,
        resolveFolder,
      }));
    }
    additionalCleanup.push(registerFileTools(ownedRegistry, fileBase, { nodeId: options.nodeId, resolveFolder }));
    if (options.wikiManager) {
      additionalCleanup.push(registerWikiTools(ownedRegistry, options.wikiManager, options.wikiDefaultId ?? 'default', options.wikiAccess, async conversationId => {
        const wiki = (await options.storage?.getConversationMeta(conversationId))?.wiki;
        return wiki?.nodeId === options.nodeId ? wiki.workspaceId : undefined;
      }, resolveFolder));
    }
    if (options.includeVscodeCli !== false) {
      additionalCleanup.push(registerVscodeTools(ownedRegistry));
    }
    additionalCleanup.push(registerGenericNodeTools(ownedRegistry, resolveFolder));
    additionalCleanup.push(registerScreenshotTool(ownedRegistry));
    return () => {
      disposeRegistrations();
    };
  } catch (error) {
    try {
      disposeRegistrations();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Node environment tool registration and rollback failed',
      );
    }
    throw error;
  }
}
