import { generateTaskConversationTitle, initialConversationTitle } from '../../agent-management/conversationTitle.js';
import { waitForCondition } from '../../orchestration/agentClient.js';
import { createAgentClient } from '../../orchestration/index.js';
import type { AgentOrchestrationClient } from '../../orchestration/index.js';
import { loopRunConversationId } from '../../orchestration/loopRuntimeDriver.js';
import { safeErrorMessageFromUnknown } from '../../safeError.js';
import { MEMELOOP_STRUCTURED_TOOL_KEY, truncateToolSummary } from '../structuredToolResult.js';
import { collectAgentLoopText } from './agentLoopOutput.js';
import { type BuiltinToolContext, type BuiltinToolImpl, requireBuiltinLocalNodeId } from './types.js';

const TOOL_ID = 'spawnAgent';

async function supportsAgentWorkload(client: AgentOrchestrationClient): Promise<boolean> {
  try {
    const caps = await client.getCapabilities();
    return caps.operations.includes('apply') && caps.resourceKinds.includes('AgentWorkload');
  } catch {
    return false;
  }
}

async function runSpawnAgentViaOrchestration(
  client: AgentOrchestrationClient,
  context: BuiltinToolContext,
  definitionId: string,
  message: string,
  conversationId: string,
  localNodeId: string | undefined,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const agents = createAgentClient(client);
  const workloadName = conversationId;
  const runName = workloadName + '-run';
  conversationId = loopRunConversationId(runName);
  await createSpawnMetadata(context, definitionId, message, conversationId);
  await agents.createWorkload({
    name: workloadName,
    profileId: definitionId,
    promptReference: message,
    completionPolicy: 'complete',
  });
  signal?.throwIfAborted();
  // The existing workload controller owns its canonical run binding and creates this deterministic run.
  const result = await waitForCondition(
    async () => {
      const run = await agents.getRun(runName);
      const phase = run?.status?.phase;
      if (phase === 'Failed' || phase === 'Cancelled') throw new Error(run?.status?.summary || 'Sub-agent ' + phase);
      return run && { ...run, status: { ...run.status, conditions: phase === 'Completed' ? [{ type: 'Completed', status: 'True' as const }] : run.status?.conditions } };
    },
    { type: 'Completed', status: 'True' },
    { timeout: 30_000, interval: 1000, signal },
  );
  signal?.throwIfAborted();
  const finalRun = await agents.getRun(runName);
  signal?.throwIfAborted();
  const { reference: conversationReference, summary: savedSummary } = await readSpawnReference(context, conversationId, message);
  const summary = savedSummary || finalRun?.status?.summary || '(no summary)';
  const shortSummary = truncateToolSummary(summary);
  const nodeId = requireBuiltinLocalNodeId(localNodeId);
  return {
    summary: shortSummary,
    conversationRef: conversationReference,
    conversationId,
    definitionId,
    [MEMELOOP_STRUCTURED_TOOL_KEY]: {
      summary: shortSummary,
      detailRef: {
        type: 'agent-run',
        ...conversationReference,
        ...(finalRun ? { runId: finalRun.metadata.uid } : {}),
        nodeId,
        resourceVersion: result.observedResourceVersion,
      },
    },
  };
}

async function runSpawnAgentLocally(
  context: BuiltinToolContext,
  definitionId: string,
  message: string,
  conversationId: string,
  localNodeId: string | undefined,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  await createSpawnMetadata(context, definitionId, message, conversationId);
  const fullSummary = await collectAgentLoopText(
    context.runLocalAgent!({ conversationId, message, signal }),
    signal,
  );
  const shortSummary = truncateToolSummary(fullSummary);
  const { reference: conversationReference } = await readSpawnReference(context, conversationId, message);
  const nodeId = requireBuiltinLocalNodeId(localNodeId);
  return {
    summary: shortSummary,
    conversationRef: conversationReference,
    conversationId,
    definitionId,
    [MEMELOOP_STRUCTURED_TOOL_KEY]: {
      summary: shortSummary,
      detailRef: {
        type: 'agent-run',
        ...conversationReference,
        nodeId,
      },
    },
  };
}

async function createSpawnMetadata(context: BuiltinToolContext, definitionId: string, message: string, conversationId: string) {
  const title = initialConversationTitle(message);
  context.operationSignal?.throwIfAborted();
  await context.storage.appendLocalEvent({
    kind: 'metadataPatch',
    eventId: 'metadata:create:' + conversationId,
    conversationId,
    originNodeId: requireBuiltinLocalNodeId(context.localNodeId),
    timestamp: Date.now(),
    patch: { definitionId, title, executionPeerId: requireBuiltinLocalNodeId(context.localNodeId), isUserInitiated: false },
  });
  void generateTaskConversationTitle(context, conversationId, message);
}
async function readSpawnReference(context: BuiltinToolContext, conversationId: string, task: string) {
  const page = await context.storage.getMessagePage(conversationId, { limit: 50, maxBytes: 256 * 1024, direction: 'backward' });
  const finalMessage = page.reset ? undefined : [...page.items].reverse().find(item => item.role === 'assistant');
  const persisted = await context.storage.getConversationMeta(conversationId);
  return {
    reference: { conversationId, title: initialConversationTitle(persisted?.title || task), ...(finalMessage ? { messageId: finalMessage.messageId } : {}) },
    summary: finalMessage?.content,
  };
}

export const spawnAgentConfigSchema = {
  type: 'object',
  properties: {
    definitionId: { type: 'string', description: 'Agent definition ID to use for the agent-run' },
    message: { type: 'string', description: 'User message / task for the agent-run' },
  },
  required: ['definitionId', 'message'],
} as const;

export const spawnAgentImpl: BuiltinToolImpl = async (arguments_, context) => {
  context.operationSignal?.throwIfAborted();
  const definitionId = arguments_.definitionId as string | undefined;
  const message = arguments_.message as string | undefined;

  if (typeof definitionId !== 'string' || !definitionId.trim() || typeof message !== 'string' || !message.trim()) {
    return { error: 'spawnAgent requires definitionId and message' };
  }

  const conversationId = `spawn:${crypto.randomUUID()}`;

  try {
    if (context.orchestration && (await supportsAgentWorkload(context.orchestration))) {
      context.operationSignal?.throwIfAborted();
      return await runSpawnAgentViaOrchestration(
        context.orchestration,
        context,
        definitionId,
        message,
        conversationId,
        context.localNodeId,
        context.operationSignal,
      );
    }

    if (!context.runLocalAgent) {
      return {
        error: 'Local agent runner not configured (no runLocalAgent in context).',
      };
    }
    return await runSpawnAgentLocally(
      context,
      definitionId,
      message,
      conversationId,
      context.localNodeId,
      context.operationSignal,
    );
  } catch (error) {
    if (context.operationSignal?.aborted) context.operationSignal.throwIfAborted();
    const errorMessage = safeErrorMessageFromUnknown(error, { fallback: 'Agent spawn failed' });
    return { error: `spawnAgent failed: ${errorMessage}`, conversationId };
  }
};

export function getSpawnAgentToolId(): string {
  return TOOL_ID;
}
