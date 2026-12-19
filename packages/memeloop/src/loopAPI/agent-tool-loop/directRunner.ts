import { bindGoalScriptClient } from '../../agent-management/goal.js';
import type { AgentFrameworkContext } from '../../types.js';
import { createScriptStepEmitter, messageStep, yieldScriptResult } from '../scriptRuntime.js';
import type { AgentLoopGenerator, AgentLoopInput, AgentLoopStep } from '../types.js';
import { resolveWorkflowSettings } from '../workflowCapabilities.js';
import type { AgentToolLoopContext, AgentToolLoopScript, AgentToolLoopScriptContext } from './contracts.js';
import { bindConversationTools } from './conversationTools.js';
import { defaultWorkflowScript, legacyWorkflowCapabilities } from './defaultWorkflow.js';
import { freezeConversationInbox } from './inboxProjection.js';
import { createAgentToolLoopState, refreshAgentToolLoopDefinition, runAgentToolLoopIteration, startAgentToolLoopTurn, stopAgentToolLoopTurn } from './turnPrimitives.js';

/**
 * Direct agent/tool runner with no dynamic script-loader dependency.
 *
 * This is the portable path used by React Native. Hosts that need deployable
 * script references use `createAgentToolLoopDefinition` from the full entry.
 */
export function createAgentToolLoopRunner(
  context: AgentFrameworkContext,
): (input: AgentLoopInput) => AgentLoopGenerator {
  const workflowCapabilities = { ...context.workflowCapabilities, ...legacyWorkflowCapabilities };
  return input => runWorkflow(defaultWorkflowScript, input, { ...context, workflowCapabilities });
}

/** Common execution path for statically imported and host-loaded scripts. */
export async function* runWorkflow(
  script: AgentToolLoopScript,
  input: AgentLoopInput,
  context: AgentToolLoopContext,
): AgentLoopGenerator {
  if (context.resolveConversationTools) {
    context = await bindConversationTools(context, input.conversationId, input.runId, input.signal);
  }
  const capabilities = context.workflowCapabilities;
  if (capabilities?.settings || capabilities?.sendModes?.length) {
    const preferences = input.workflowSettings ?? (context.profile ? await context.getWorkflowSettings?.(context.profile) : undefined);
    input = { ...input, workflowSettings: resolveWorkflowSettings(capabilities, preferences) };
  }
  const emittedSteps: AgentLoopStep[] = [];
  const emit = createScriptStepEmitter(emittedSteps, context.runtime?.emit);
  const frozenIterations = new WeakMap<object, number>();
  const freezeInbox: AgentToolLoopScriptContext['freezeInbox'] = async state => {
    if (frozenIterations.get(state) === state.iteration) return;
    // An explicit freeze call is also workflow opt-in, including scripts without metadata.
    context.workflowCapabilities = { ...context.workflowCapabilities, inbox: true };
    await freezeConversationInbox(context, input, state);
    frozenIterations.set(state, state.iteration);
  };
  const result = await script({
    input,
    context,
    profile: context.profile,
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
    isCancelled: () =>
      context.runtime?.signal?.cancelled === true ||
      (context.runCancellation?.has(input.runId ?? '') === true) ||
      (context.conversationCancellation?.has(input.conversationId) === true),
    log: (event, data) => {
      context.runtime?.log?.(event, data);
      context.logger?.debug?.(event, data);
    },
  });
  yield* yieldScriptResult(result, emittedSteps);
}
