import { bindGoalScriptClient } from '../../agent-management/goal.js';
import type { WorkflowContext } from '../../types.js';
import { createWorkflowSteps } from '../agent-agent-loop/workflowSteps.js';
import { bindWorkflowTools, createAgentWorkflowTools, workflowCancelled } from '../agent-agent-loop/workflowTools.js';
import { toPersona } from '../persona.js';
import { messageStep } from '../scriptRuntime.js';
import type { AgentLoopGenerator, AgentLoopInput } from '../types.js';
import { workflowRunSettings } from '../workflowCapabilities.js';
import { createWorkflowHooks, type WorkflowContributionPoints } from '../workflowHooks.js';
import type { AgentToolLoopContext, AgentToolLoopScript, AgentToolLoopScriptContext } from './contracts.js';
import { bindConversationTools } from './conversationTools.js';
import { defaultContributionPoints, defaultWorkflowCapabilities, defaultWorkflowScript } from './defaultWorkflow.js';
import { freezeConversationInbox } from './inboxProjection.js';
import { waitForAbortable } from './llmStream.js';
import { appendLocalMessageEvent, type ToolActivity, turnToolActivity } from './localMessageEvent.js';
import { createAgentToolLoopState, refreshAgentToolLoopDefinition, runAgentToolLoopIteration, startAgentToolLoopTurn, stopAgentToolLoopTurn } from './turnPrimitives.js';

/**
 * Direct agent/tool runner with no dynamic script-loader dependency.
 *
 * This is the portable path used by React Native. Hosts that need deployable
 * script references use `createAgentToolLoopDefinition` from the full entry.
 */
export function createAgentToolLoopRunner(
  context: WorkflowContext,
): (input: AgentLoopInput) => AgentLoopGenerator {
  return input =>
    runWorkflow(defaultWorkflowScript, input, {
      ...context,
      workflowCapabilities: context.workflowCapabilities ?? defaultWorkflowCapabilities,
    }, defaultContributionPoints);
}

/** Common execution path for statically imported and host-loaded scripts. */
export async function* runWorkflow(
  script: AgentToolLoopScript,
  input: AgentLoopInput,
  context: AgentToolLoopContext,
  contributionPoints: WorkflowContributionPoints = {},
): AgentLoopGenerator {
  if (context.resolveConversationTools) {
    context = await bindConversationTools(context, input.conversationId, input.runId, input.signal);
  }
  const capabilities = context.workflowCapabilities;
  if (capabilities?.settings || capabilities?.sendModes?.length) {
    input = { ...input, workflowSettings: await workflowRunSettings(capabilities, context.profile, context.getWorkflowSettings, input.workflowSettings) };
  }
  const { conversationId, runId, signal } = input;
  const points = Object.keys(contributionPoints);
  const handlers = points.length && context.resolveWorkflowHookHandlers
    ? await waitForAbortable(context.resolveWorkflowHookHandlers({ conversationId, runId, points, signal }), signal)
    : [];
  const activity: ToolActivity = new Map();
  if (handlers.length) context = Object.assign({}, context, { [turnToolActivity]: activity });
  const hooks = createWorkflowHooks({
    contributionPoints,
    handlers,
    signal,
    onDiagnostic: diagnostic => context.logger?.warn?.('[workflow] hook failed', diagnostic),
  });
  const consumed = new Set<string>();
  const { emit, stream } = createWorkflowSteps(context.runtime?.emit);
  const frozenIterations = new WeakMap<object, number>();
  const freezeInbox: AgentToolLoopScriptContext['freezeInbox'] = async state => {
    if (frozenIterations.get(state) === state.iteration) return;
    // An explicit freeze call is also workflow opt-in, including scripts without metadata.
    context.workflowCapabilities = { ...context.workflowCapabilities, inbox: true };
    await freezeConversationInbox(context, input, state);
    frozenIterations.set(state, state.iteration);
  };
  const result = script({
    hooks,
    tools: bindWorkflowTools(createAgentWorkflowTools({ input, context, emit }), signal),
    toolActivity: () => [...activity.values()],
    async appendWorkflowInput(state, point, produce) {
      const turnId = input.backgroundDelivery?.occurrenceId ?? input.userMessage?.turnId;
      if (!turnId || !Object.hasOwn(contributionPoints, point)) throw new Error('Invalid workflow input');
      if (!handlers.some(handler => handler.point === point)) return false;
      const messageId = `workflow:${JSON.stringify([turnId, point])}`;
      if (consumed.has(messageId) || await context.storage.getMessageById?.(conversationId, messageId)) return false;
      signal?.throwIfAborted();
      const text = await produce();
      signal?.throwIfAborted();
      if (!text?.trim()) return false;
      await appendLocalMessageEvent(context, {
        conversationId,
        message: {
          // Hidden events are receipts, excluded from model history by every storage adapter.
          messageId,
          turnId,
          role: 'agent',
          content: text,
          parts: [{ type: 'text', text }],
          metadata: { workflowInput: point },
        },
      });
      consumed.add(messageId);
      state.stopReason = undefined;
      return true;
    },
    input,
    context,
    profile: context.profile,
    get persona() {
      return context.profile ? toPersona(context.profile) : undefined;
    },
    goal: bindGoalScriptClient(context.goals, input),
    createState: () => createAgentToolLoopState(),
    startTurn: state => startAgentToolLoopTurn(context, input, state),
    freezeInbox,
    runIteration: async function*(state) {
      if (context.workflowCapabilities?.inbox === true) await freezeInbox(state);
      return yield* runAgentToolLoopIteration(context, input, state);
    },
    refreshDefinition: state => refreshAgentToolLoopDefinition(context, input, state),
    stopTurn: (state, reason) => stopAgentToolLoopTurn(context, input, state, reason),
    emit,
    finish: message => {
      emit(typeof message === 'string' ? messageStep(message) : message);
    },
    isCancelled: () => workflowCancelled(input, context),
    log: (event, data) => {
      context.runtime?.log?.(event, data);
      context.logger?.debug?.(event, data);
    },
  });
  // The builtin model workflow already yields each iteration directly.
  yield* stream(result, script !== defaultWorkflowScript);
}
