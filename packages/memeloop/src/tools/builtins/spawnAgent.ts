import { generateTaskConversationTitle, initialConversationTitle } from '../../agent-management/conversationTitle.js';
import type { DetailReference } from '../../conversation/index.js';
import { waitForAbortable } from '../../loopAPI/agent-tool-loop/llmStream.js';
import type { AgentLoopStep } from '../../loopAPI/types.js';
import { createAgentClient } from '../../orchestration/agentClient.js';
import { loopRunConversationId } from '../../orchestration/loopRuntimeDriver.js';
import { agentWorkloadReference } from '../../orchestration/resources.js';
import { MEMELOOP_STRUCTURED_TOOL_KEY, truncateToolSummary } from '../structuredToolResult.js';
import { collectAgentLoopText, confirmBackgroundStop, stopUnconfirmed, supportsAgentWorkload, waitForChildRun } from './agentLoopOutput.js';
import { formatAgentDelegatePrompt } from './agentToolContracts.js';
import { type BuiltinToolContext, requireBuiltinLocalNodeId } from './types.js';

export interface ChildRequest {
  profileId: string;
  prompt: string;
  context?: string;
  conversationId?: string;
  runId?: string;
}

export interface PreparedChild {
  conversationId: string;
  execute(signal?: AbortSignal, onStep?: (step: AgentLoopStep) => void, bindResource?: (id: string) => Promise<void>): Promise<{
    text: string;
    conversationRef: DetailReference;
  }>;
}

/** New conversations only. The scoped workflow runner owns existing bindings and checkpoints. */
async function createSpawnMetadata(context: Partial<BuiltinToolContext>, request: ChildRequest, conversationId: string, signal?: AbortSignal) {
  const { storage, localNodeId } = context;
  if (!storage || !localNodeId) return;
  signal?.throwIfAborted();
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    eventId: 'metadata:create:' + conversationId,
    conversationId,
    originNodeId: localNodeId,
    timestamp: Date.now(),
    patch: { definitionId: request.profileId, title: initialConversationTitle(request.prompt), executionPeerId: localNodeId, isUserInitiated: false },
  });
  signal?.throwIfAborted();
  void generateTaskConversationTitle({ ...context, storage, operationSignal: signal }, conversationId, request.prompt);
}

/** A workload owns a single fresh conversation, and its controller creates the canonical run. */
export function prepareWorkload(
  context: Partial<BuiltinToolContext>,
  request: ChildRequest,
  background: boolean,
  nodeId?: string,
): PreparedChild {
  const client = context.orchestration!;
  const agents = createAgentClient(client);
  const name = `spawn:${crypto.randomUUID()}`;
  const runName = name + '-run';
  const conversationId = loopRunConversationId(runName);
  const permissions = context.agentProfiles?.getAgentProfile(request.profileId)?.permissions;
  return {
    conversationId,
    async execute(signal, _onStep, bindResource) {
      signal?.throwIfAborted();
      await bindResource?.(runName);
      signal?.throwIfAborted();
      if (!nodeId) await createSpawnMetadata(context, request, conversationId, signal);
      signal?.throwIfAborted();
      const workload = await waitForAbortable(
        agents.createWorkload({
          signal,
          name,
          profileId: request.profileId,
          promptReference: formatAgentDelegatePrompt(request),
          completionPolicy: 'complete',
          ...(nodeId && { placement: { requiredNode: nodeId } }),
          ...(permissions && { toolPolicy: { defaultAction: permissions.default, rules: permissions.rules } }),
        }),
        signal,
      ).catch((error: unknown) => {
        if (background && (signal?.aborted || (error instanceof Error && 'code' in error && error.code === 'UNKNOWN_EFFECT'))) throw stopUnconfirmed(error);
        throw error;
      });
      const run = await waitForChildRun(agents, runName, signal).catch(async (error: unknown) => {
        const { uid, namespace } = workload.metadata;
        const stop = async (confirmation: AbortSignal) => {
          if (!uid || workload.metadata.name !== name) return false;
          // The workload controller observes the delete event; acceptance alone is not a stop receipt.
          const deleted = await client.delete(agentWorkloadReference(name, namespace), { signal: confirmation, preconditions: { uid } });
          if (!deleted.accepted) return false;
          const stopped = await waitForChildRun(agents, runName, confirmation);
          const binding = stopped.spec.workloadRef;
          return stopped.status?.phase === 'Cancelled' && stopped.metadata.name === runName && binding?.name === name && binding.uid === uid &&
            (binding.namespace ?? stopped.metadata.namespace ?? 'default') === (namespace ?? 'default') &&
            !stopped.status.summary?.startsWith('UNKNOWN_EFFECT:');
        };
        if (background) await confirmBackgroundStop(stop);
        else if (signal?.aborted) void confirmBackgroundStop(stop).catch(() => undefined);
        throw error;
      });
      if (run.status?.phase !== 'Completed') {
        if (background && run.status?.summary?.startsWith('UNKNOWN_EFFECT:')) throw stopUnconfirmed();
        throw new Error(run.status?.summary || `Sub-agent ${run.status?.phase}`);
      }
      const storage = !nodeId && context.storage;
      // The workload has a fresh conversation, but a follow-up turn may already exist by the time the controller reports completion.
      const first = storage && await storage.getConversationEventPage(conversationId, { limit: 8, direction: 'forward', signal });
      const root = first && first.items.find(event => event.kind === 'message' && event.message.role === 'user');
      const turnId = root && root.kind === 'message' ? root.message.turnId : undefined;
      const page = storage && turnId && await storage.getMessagePage(conversationId, { turnId, limit: 1, maxBytes: 256 * 1024, direction: 'backward' });
      const tail = page && !page.reset ? page.items[0] : undefined;
      const finalMessage = tail?.role === 'assistant' && tail.turnId === turnId ? tail : undefined;
      const title = storage && (await storage.getConversationMeta(conversationId))?.title;
      signal?.throwIfAborted();
      return {
        text: finalMessage?.content || run.status?.summary || '(no summary)',
        conversationRef: {
          type: 'agent-run',
          conversationId,
          runId: run.metadata.uid,
          nodeId: nodeId ?? requireBuiltinLocalNodeId(context.localNodeId),
          resourceVersion: run.metadata.resourceVersion,
          title: initialConversationTitle(title || request.prompt),
          ...(finalMessage && { messageId: finalMessage.messageId }),
        },
      };
    },
  };
}

export async function prepareSpawn(
  context: Partial<BuiltinToolContext>,
  request: ChildRequest,
  background: boolean,
): Promise<PreparedChild> {
  context.operationSignal?.throwIfAborted();
  if (!request.conversationId && context.orchestration && await supportsAgentWorkload(context.orchestration, context.operationSignal)) {
    return prepareWorkload(context, request, background);
  }
  const { profileId } = request;
  const prompt = formatAgentDelegatePrompt(request);
  const run = context.runChildAgent;
  const local = context.runLocalAgent;
  if (!run && !local) throw new Error('Local agent runner not configured');
  const conversationId = request.conversationId ?? `spawn:${crypto.randomUUID()}`;
  const runId = request.runId ?? crypto.randomUUID();
  return {
    conversationId,
    async execute(signal, onStep, bindResource) {
      signal?.throwIfAborted();
      await bindResource?.(runId);
      signal?.throwIfAborted();
      if (!request.conversationId) await createSpawnMetadata(context, request, conversationId, signal);
      signal?.throwIfAborted();
      const source = run
        ? run({ profileId, prompt, conversationId, runId, ...(signal && { signal }) })
        : local!.call({ ...context, operationSignal: signal }, { conversationId, message: prompt, runId, signal });
      const text = await collectAgentLoopText(source, signal, onStep, background);
      const storage = context.storage;
      const page = storage && await storage.getMessagePage(conversationId, { limit: 50, maxBytes: 256 * 1024, direction: 'backward' });
      // A later turn can already have appended a reply. Never use it as this run's output or its link.
      const finalMessage = page && !page.reset
        ? [...page.items].reverse().find(item => item.role === 'assistant' && item.turnId.startsWith(`${runId}:child:`) && item.content.trim() === text)
        : undefined;
      const title = (await storage?.getConversationMeta(conversationId))?.title;
      signal?.throwIfAborted();
      return {
        text,
        conversationRef: {
          type: 'agent-run',
          conversationId,
          runId,
          ...(context.localNodeId && { nodeId: context.localNodeId }),
          title: initialConversationTitle(title || request.prompt),
          ...(finalMessage && { messageId: finalMessage.messageId }),
        },
      };
    },
  };
}

export function childToolResult({ text, conversationRef }: Awaited<ReturnType<PreparedChild['execute']>>) {
  const summary = truncateToolSummary(text);
  return {
    summary,
    conversationId: conversationRef.conversationId,
    conversationRef,
    [MEMELOOP_STRUCTURED_TOOL_KEY]: { summary, detailRef: conversationRef },
  };
}
