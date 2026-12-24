import { generateTaskConversationTitle, initialConversationTitle } from '../../agent-management/conversationTitle.js';
import { createAgentClient } from '../../orchestration/index.js';
import type { AgentOrchestrationClient } from '../../orchestration/index.js';
import { loopRunConversationId } from '../../orchestration/loopRuntimeDriver.js';
import { safeErrorMessageFromUnknown } from '../../safeError.js';
import { MEMELOOP_STRUCTURED_TOOL_KEY, truncateToolSummary } from '../structuredToolResult.js';
import { collectAgentLoopText, localAgentRunner, supportsAgentWorkload, waitForChildRun } from './agentLoopOutput.js';
import { type BuiltinToolContext, type BuiltinToolImpl, requireBuiltinLocalNodeId } from './types.js';

const TOOL_ID = 'spawnAgent';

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
  signal?.throwIfAborted();
  await agents.createWorkload({
    signal,
    name: workloadName,
    profileId: definitionId,
    promptReference: message,
    completionPolicy: 'complete',
  });
  signal?.throwIfAborted();
  // The existing workload controller owns its canonical run binding and creates this deterministic run.
  const result = await waitForChildRun(agents, runName, signal);
  signal?.throwIfAborted();
  const finalRun = await agents.getRun(runName, undefined, signal);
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
  run: NonNullable<BuiltinToolContext['runLocalAgent']>,
  definitionId: string,
  message: string,
  conversationId: string,
  localNodeId: string | undefined,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  await createSpawnMetadata(context, definitionId, message, conversationId);
  signal?.throwIfAborted();
  const fullSummary = await collectAgentLoopText(
    run({ conversationId, message, signal }),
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
  context.operationSignal?.throwIfAborted();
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
    if (context.orchestration && (await supportsAgentWorkload(context.orchestration, context.operationSignal))) {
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

    context.operationSignal?.throwIfAborted();
    const run = localAgentRunner(context, definitionId);
    if (!run) {
      return {
        error: 'Local agent runner not configured (no runLocalAgent in context).',
      };
    }
    return await runSpawnAgentLocally(
      context,
      run,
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
