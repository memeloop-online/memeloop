import type { ConversationTool, WorkflowContext } from 'memeloop';
import { createWikiDirectory, type WikiDirectoryOptions } from './directory.js';
import { createWikiProviderHost, type WikiProviderHost } from './providers.js';
import { createWikiModules } from './modules.js';
import { isWikiOperation, wikiOperations } from './operations.js';

export interface WikiHostOptions extends WikiDirectoryOptions {
  /** Check that this exact instance still owns the workspace. */
  isActive?: () => boolean;
  /** Rechecked for discovery and each call. An app can also create one host per authorized session. */
  allowConversation?: (conversationId: string, runId?: string) => boolean;
}

export type WikiContributions = Required<Pick<WorkflowContext, 'resolveConversationTools' | 'resolveWorkflowHookHandlers'>>;

export function createWikiHost(options: WikiHostOptions): WikiContributions & { providers: WikiProviderHost } {
  options = { ...options };
  if (!options.workspaceId.trim()) throw new TypeError('Missing Wiki workspace ID');
  const modules = createWikiModules(options.instance, options.workspaceId);
  const directory = createWikiDirectory(options, modules);
  const allowed = (id: string, run?: string) => (options.isActive?.() ?? true) && (options.allowConversation?.(id, run) ?? true);
  const requireAccess = (id: string, run?: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (!allowed(id, run)) throw new Error('Wiki unavailable');
  };
  return {
    providers: createWikiProviderHost(options, modules),
    async resolveConversationTools(id, run) {
      if (!allowed(id, run)) return [];
      const { revision, operations, summary, promptTools, contexts } = directory.snapshot();
      const contextFor = (title: string) => {
        const searchContext = contexts.byTitle.get(title);
        return searchContext ? { searchContext } : {};
      };
      const tools: ConversationTool[] = operations.map(name => ({
        name,
        ...wikiOperations[name],
        ...(name === 'wiki-catalog' && contexts.catalog && { searchContext: contexts.catalog }),
        ...(name === 'wiki-catalog' && summary && { guide: summary }),
        async execute(input, invocation) {
          requireAccess(id, run, invocation.signal);
          if (id !== invocation.conversationId || run !== invocation.runId) throw new Error('Wrong Wiki session');
          return directory.execute(name, input, revision);
        },
      }));
      if (options.access === 'trusted') {
        for (const descriptor of modules.listTools()) {
          const { title, name, description, parameters, source } = descriptor;
          const visible = () => options.visible?.(title, 'Tool', name) ?? true;
          if (isWikiOperation(name) || !visible()) continue;
          tools.push({
            name,
            ...contextFor(title),
            description,
            parameters,
            source,
            async execute(input, invocation) {
              requireAccess(id, run, invocation.signal);
              if (!visible() || id !== invocation.conversationId || run !== invocation.runId) throw new Error('Wrong Wiki session');
              return modules.executeTool(descriptor, input, invocation.signal);
            },
          });
        }
        for (const { name, source, description, parameters, operation } of promptTools) {
          tools.push({
            name,
            ...contextFor(source.tiddlerTitle),
            source,
            description,
            parameters,
            async execute(input, invocation) {
              requireAccess(id, run, invocation.signal);
              if (id !== invocation.conversationId || run !== invocation.runId) throw new Error('Wrong Wiki session');
              return directory.execute(operation, input, revision, name);
            },
          });
        }
      }
      return tools;
    },
    async resolveWorkflowHookHandlers({ conversationId, runId, points }) {
      if (options.access !== 'trusted' || !allowed(conversationId, runId)) return [];
      return modules.listHooks().filter(hook => points.includes(hook.point)).map(hook => ({
        id: hook.title,
        point: hook.point,
        invoke(input, signal) {
          requireAccess(conversationId, runId, signal);
          return modules.executeHook(hook, input, signal);
        },
      }));
    },
  };
}
