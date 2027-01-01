import { wikiPromptOperation, wikiPromptToolName } from '@memeloop/tiddlywiki';
import type { AgentRunStateStore, ConversationTool, FullAgentStorage } from 'memeloop';
import type { WikiHost } from '../knowledge/wikiManager.js';
import { isCliWikiToolName } from '../tools/wikiTools.js';

type Runs = Pick<AgentRunStateStore, 'get'>;

/** A direct entry and the by-title compatibility route share the same denials. */
function permitsWikiCall(permits: (name: string) => boolean, name: string, title?: unknown) {
  if (!permits(name)) return false;
  const parent = wikiPromptOperation(name);
  if (parent) return permits(parent);
  if (typeof title === 'string' && (name === 'wiki-run-action' || name === 'wiki-run-query')) {
    return permits(wikiPromptToolName(name === 'wiki-run-action' ? 'Actions' : 'DataSource', title));
  }
  return true;
}

/** Restrict the dedicated paired resolver without merging in local capabilities. */
export function restrictPairedWikiTools(resolve: WikiHost['resolveConversationTools'], permits: (name: string) => boolean): WikiHost['resolveConversationTools'] {
  return async (conversationId, runId) => {
    const tools = await resolve(conversationId, runId);
    return tools.filter(tool => permitsWikiCall(permits, tool.name)).map((tool): ConversationTool => ({
      ...tool,
      async execute(input, invocation) {
        if (!permitsWikiCall(permits, tool.name, input.title)) throw new Error('Wiki tool unavailable');
        return tool.execute(input, invocation);
      },
    }));
  };
}

async function activeRequester(runs: Runs, conversationId: string, runId: string) {
  if (!runId) return undefined;
  const run = await runs.get(runId);
  if (
    run?.runId !== runId || run.conversationId !== conversationId || !run.requestPeerId ||
    run.state !== 'running' || run.cancelRequestedAt !== undefined || run.finishedAt !== undefined
  ) return undefined;
  return run.requestPeerId;
}

/** Select one owner before the loop binds tools. A mixed resolver cannot claim the paired execution route. */
export function routeWikiHosts(
  runs: Runs,
  localNodeId: string,
  local: WikiHost,
  paired: WikiHost,
): WikiHost {
  async function select(conversationId: string, runId?: string) {
    if (!runId) return undefined;
    const requester = await activeRequester(runs, conversationId, runId);
    if (!requester) return undefined;
    return requester === localNodeId ? local : paired;
  }

  // Direct inspection has no special route. At admission Core gets the original
  // owner-specific resolver, never a merged catalog or a descriptor-supplied route.
  const routed: WikiHost = {
    async resolveConversationTools(conversationId, runId) {
      const owner = await select(conversationId, runId);
      return owner ? owner.resolveConversationTools(conversationId, runId) : [];
    },
    async resolveWorkflowHookHandlers(scope) {
      const owner = await select(scope.conversationId, scope.runId);
      return owner ? owner.resolveWorkflowHookHandlers(scope) : [];
    },
  };
  Object.defineProperty(routed.resolveConversationTools, 'selectForRun', {
    value: async (conversationId: string, runId: string) => (await select(conversationId, runId))?.resolveConversationTools,
  });
  return routed;
}

/** A local Wiki is never a fallback for a missing, unpaired or revoked remote owner. */
export function createLocalWikiHost(
  getHost: () => WikiHost | undefined | Promise<WikiHost | undefined>,
  runs: Runs,
  localNodeId: string,
  allowStandalone: boolean,
  permits: (name: string) => boolean = () => true,
  storage?: Pick<FullAgentStorage, 'getConversationMeta'>,
): WikiHost {
  async function authorized(conversationId: string, runId?: string) {
    // Standalone chat/print and local previews do not create a durable run.
    if (runId === undefined) return allowStandalone;
    return await activeRequester(runs, conversationId, runId) === localNodeId;
  }

  return {
    async resolveConversationTools(conversationId, runId) {
      if (!await authorized(conversationId, runId)) return [];
      const host = await getHost();
      if (!host) return [];
      const tools = await host.resolveConversationTools(conversationId, runId);
      if (!tools.length || !await authorized(conversationId, runId)) return [];
      return tools.filter(tool => permitsWikiCall(permits, tool.name)).map(tool => ({
        ...tool,
        async execute(input, invocation) {
          if (
            invocation.conversationId !== conversationId || invocation.runId !== runId ||
            !await authorized(conversationId, runId)
          ) throw new Error('Local Wiki requires the original active local run');
          invocation.signal?.throwIfAborted();
          if (!permitsWikiCall(permits, tool.name, input.title)) throw new Error('Wiki tool unavailable');
          // Only ordinary selectable tools follow the conversation. Never redirect
          // a plugin, hook, model provider or a paired peer to another Wiki.
          if (
            storage && isCliWikiToolName(tool.name) && !Object.hasOwn(input, 'workspaceId') &&
            Object.hasOwn(tool.parameters.properties ?? {}, 'workspaceId')
          ) {
            const wiki = (await storage.getConversationMeta(conversationId))?.wiki;
            if (!await authorized(conversationId, runId)) throw new Error('Local Wiki requires the original active local run');
            invocation.signal?.throwIfAborted();
            if (wiki?.nodeId === localNodeId) input = { ...input, workspaceId: wiki.workspaceId };
          }
          // Trusting Wiki code does not grant it a bridge to file, terminal or other host tools.
          const { tools: _tools, ...scope } = invocation;
          return tool.execute(input, scope);
        },
      }));
    },
    async resolveWorkflowHookHandlers(scope) {
      const { conversationId, runId, points, signal } = scope;
      if (!points.length || !await authorized(conversationId, runId)) return [];
      signal?.throwIfAborted();
      const host = await getHost();
      if (!host) return [];
      const handlers = await host.resolveWorkflowHookHandlers(scope);
      if (!handlers.length || !await authorized(conversationId, runId)) return [];
      return handlers.map(handler => ({
        ...handler,
        async invoke(input, invocationSignal) {
          if (!await authorized(conversationId, runId)) throw new Error('Local Wiki requires the original active local run');
          signal?.throwIfAborted();
          invocationSignal.throwIfAborted();
          return handler.invoke(input, invocationSignal);
        },
      }));
    },
  };
}
