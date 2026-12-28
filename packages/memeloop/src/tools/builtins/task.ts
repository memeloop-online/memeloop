import { z } from 'zod';

import { type BackgroundTaskService, parseBackground } from '../../agent-management/backgroundTasks.js';
import { initialConversationTitle } from '../../agent-management/conversationTitle.js';
import type { AgentLoopStep } from '../../loopAPI/types.js';
import { safeErrorMessageFromUnknown } from '../../safeError.js';
import { toolSchemaToJsonSchema } from '../schemaRegistry.js';
import { truncateToolSummary } from '../structuredToolResult.js';
import { agentDelegateArguments, formatAgentDelegatePrompt } from './agentToolContracts.js';
import { prepareRemoteAgent } from './remoteAgent.js';
import { type ChildRequest, childToolResult, prepareSpawn } from './spawnAgent.js';
import type { BuiltinToolContext, BuiltinToolImpl } from './types.js';

export { RUN_CHILD_AGENT_ID } from './agentToolContracts.js';
export const RUN_CHILD_AGENT_DESCRIPTION = 'Delegate one task to a child profile. By default return a background receipt without waking the parent. ' +
  'Use background:false to wait for the final summary and conversationRef.';

const identifier = z.string().trim().min(1);
const childSchema = agentDelegateArguments.extend({
  nodeId: identifier.optional().meta({ description: 'Execute on this remote node instead of locally.' }),
});

// A workflow needs an explicit profile to allocate or resume a deterministic child identity.
export const workflowChildSchema = childSchema.extend({
  profileId: identifier,
  prompt: agentDelegateArguments.shape.prompt.optional(),
  conversationId: identifier.optional(),
  runId: identifier.optional(),
});

/** Synchronous discovery cannot infer remote placement from a client object alone.
 * Pass remoteWorkload only after the host has verified AgentWorkload/AgentRun support. */
export function childAgentParameters(
  schema: typeof childSchema | typeof workflowChildSchema,
  context: Partial<BuiltinToolContext> = {},
  remoteWorkload = false,
) {
  const remote = typeof context.sendRpcToNode === 'function' || (remoteWorkload && hasWorkloadClient(context));
  const parameters = toolSchemaToJsonSchema(schema);
  const { properties } = parameters;
  if (!remote && properties && typeof properties === 'object' && !Array.isArray(properties)) delete properties.nodeId;
  return parameters;
}

export function runChildAgentParametersFor(context: Partial<BuiltinToolContext>, remoteWorkload = false) {
  return childAgentParameters(childSchema, context, remoteWorkload);
}

export const runChildAgentConfigSchema = runChildAgentParametersFor({});

function hasWorkloadClient({ orchestration }: Partial<BuiltinToolContext>): boolean {
  return typeof orchestration?.getCapabilities === 'function' && typeof orchestration.apply === 'function' && typeof orchestration.get === 'function';
}

export function canRunChildAgent(context: Partial<BuiltinToolContext>): boolean {
  return typeof context.runChildAgent === 'function' || typeof context.runLocalAgent === 'function' || typeof context.sendRpcToNode === 'function' ||
    hasWorkloadClient(context);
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
    ? await prepareRemoteAgent(context, { profileId: request.profileId, prompt: formatAgentDelegatePrompt(request) }, request.nodeId, Boolean(background))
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
    const request = childSchema.parse(arguments_);
    context.operationSignal?.throwIfAborted();
    const parent = context.activeToolConversationId;
    // Only the invocation's durable binding may supply an omitted profile. A
    // conversation ID, runtime default or another invocation's profile is not a role.
    const profileId = request.profileId ?? (parent?.trim() ? (await context.storage?.getConversationMeta(parent))?.definitionId?.trim() : undefined);
    if (!profileId) throw new Error('agent-delegate requires profileId when the parent has no bound profile');
    const result = await delegateChildAgent(context, { ...request, profileId });
    // The script bridge unwraps `result` into a JSON value; a structured agent-run instead projects its summary and link.
    return 'taskId' in result ? { result } : childToolResult(result);
  } catch (error) {
    context.operationSignal?.throwIfAborted();
    return { error: safeErrorMessageFromUnknown(error, { fallback: 'Child agent execution failed' }) };
  }
};
