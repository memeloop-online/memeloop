import { z } from 'zod';

import { backgroundOptionSchema, type BackgroundTaskService, parseBackground } from '../../agent-management/backgroundTasks.js';
import { initialConversationTitle } from '../../agent-management/conversationTitle.js';
import type { AgentLoopStep } from '../../loopAPI/types.js';
import { safeErrorMessageFromUnknown } from '../../safeError.js';
import { truncateToolSummary } from '../structuredToolResult.js';
import { prepareRemoteAgent } from './remoteAgent.js';
import { type ChildRequest, childToolResult, prepareSpawn } from './spawnAgent.js';
import type { BuiltinToolContext, BuiltinToolImpl } from './types.js';

export const RUN_CHILD_AGENT_ID = 'runChildAgent';
export const RUN_CHILD_AGENT_DESCRIPTION = 'Delegate one task to a child profile. By default return a background receipt without waking the parent. ' +
  'Use background:false to wait for the final summary and conversationRef. Set nodeId for a remote execution target.';

const identifier = z.string().trim().min(1);
const prompt = z.string().regex(/\S/u);
const childSchema = z.strictObject({
  profileId: identifier,
  prompt,
  nodeId: identifier.optional(),
  background: z.unknown().optional(),
});

// Only a trusted workflow can resume its own checkpointed child and default the prompt to its input.
export const workflowChildSchema = childSchema.extend({
  prompt: prompt.optional(),
  conversationId: identifier.optional(),
  runId: identifier.optional(),
});

export function childAgentParameters(schema: typeof childSchema | typeof workflowChildSchema) {
  const json = z.toJSONSchema(schema, { io: 'input' });
  return { ...json, additionalProperties: false, properties: { ...json.properties, background: backgroundOptionSchema } };
}

export const runChildAgentConfigSchema = childAgentParameters(childSchema);

export function canRunChildAgent(context: Partial<BuiltinToolContext>): boolean {
  return typeof context.runChildAgent === 'function' || typeof context.runLocalAgent === 'function' || typeof context.sendRpcToNode === 'function' ||
    (typeof context.orchestration?.getCapabilities === 'function' && typeof context.orchestration.apply === 'function' && typeof context.orchestration.get === 'function');
}

interface WorkflowProgress {
  started(conversationId: string): void;
  step(step: AgentLoopStep): void;
  checkCancelled(): void;
}

/** Both hosts pass through their own permission gate before reaching this shared dispatch boundary. */
export async function delegateChildAgent(
  context: Partial<BuiltinToolContext>,
  request: ChildRequest & { nodeId?: string; background?: unknown },
  progress?: WorkflowProgress,
) {
  const { operationSignal: signal, activeToolConversationId: conversationId } = context;
  signal?.throwIfAborted();
  const service: BackgroundTaskService | undefined = context.backgroundTasks;
  const background = parseBackground(request.background);
  if (background && (!service || !conversationId?.trim())) {
    throw new Error('Background delegation requires backgroundTasks and an active conversation. Use background:false to wait.');
  }
  if (request.nodeId && (request.conversationId || request.runId)) {
    throw new Error('Remote delegation allocates its own child conversation and run');
  }
  const child = request.nodeId
    ? await prepareRemoteAgent(context, request, request.nodeId, Boolean(background))
    : await prepareSpawn(context, request, Boolean(background));
  signal?.throwIfAborted();
  progress?.checkCancelled();
  if (background && service && conversationId) {
    const receipt = await service.start({
      conversationId,
      runId: context.activeToolRunId,
      toolCallId: context.activeToolCallId,
      kind: 'agent',
      label: initialConversationTitle(request.prompt),
      background,
      childConversationId: child.conversationId,
      signal,
    }, async ({ signal: taskSignal, bindResource }) => {
      const result = await child.execute(taskSignal, undefined, bindResource);
      return {
        ok: true,
        summary: truncateToolSummary(result.text),
        detailRef: result.conversationRef.messageId ?? result.conversationRef.runId ?? child.conversationId,
      };
    });
    const { taskId, revision, state, childConversationId } = receipt;
    return { taskId, revision, state, ...(childConversationId && { resourceRef: childConversationId }) };
  }
  progress?.started(child.conversationId);
  const result = await child.execute(
    signal,
    progress
      ? step => {
        progress.step(step);
      }
      : undefined,
  );
  signal?.throwIfAborted();
  progress?.checkCancelled();
  return result;
}

export const runChildAgentImpl: BuiltinToolImpl = async (arguments_, context) => {
  try {
    const result = await delegateChildAgent(context, childSchema.parse(arguments_));
    // The script bridge unwraps `result` into a JSON value; a structured agent-run instead projects its summary and link.
    return 'taskId' in result ? { result } : childToolResult(result);
  } catch (error) {
    context.operationSignal?.throwIfAborted();
    return { error: safeErrorMessageFromUnknown(error, { fallback: 'Child agent execution failed' }) };
  }
};
