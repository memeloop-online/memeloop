import { linkAbortSignals } from '../../agent-management/abortSignals.js';
import { parseBackground } from '../../agent-management/backgroundTasks.js';
import type { DetailReference } from '../../conversation/index.js';
import { createAgentClient } from '../../orchestration/agentClient.js';
import { agentClientTools } from '../../orchestration/agentClientTools.js';
import { safeErrorFromUnknown } from '../../safeError.js';
import { runScript, type ScriptContext, type ScriptTools } from '../../scripts.js';
import { supportsAgentWorkload } from '../../tools/builtins/agentLoopOutput.js';
import { canRunChildAgent, childAgentParameters, delegateChildAgent, RUN_CHILD_AGENT_DESCRIPTION, RUN_CHILD_AGENT_ID, workflowChildSchema } from '../../tools/builtins/task.js';
import type { BuiltinToolContext } from '../../tools/builtins/types.js';
import { toolSchemaToJsonSchema } from '../../tools/schemaRegistry.js';
import { truncateToolSummary } from '../../tools/structuredToolResult.js';
import { disabledToolNames, isToolDisabled } from '../../tools/toolPolicy.js';
import { createToolPermissionCheck, gateToolCallsWithPreToolUse, normalizePendingToolCall } from '../agent-tool-loop/toolUseGate.js';
import type { AgentDefinition, AgentLoopInput, AgentLoopRuntime, AgentLoopStep } from '../types.js';

export interface ChildAgentResult {
  profileId: string;
  conversationId: string;
  conversationRef: DetailReference;
  summary: string;
  steps: AgentLoopStep[];
  text: string;
}

export interface AgentWorkflowToolOptions {
  input: AgentLoopInput;
  context: Partial<BuiltinToolContext> & { profile?: AgentDefinition; runtime?: Partial<AgentLoopRuntime>; invocationId?: string; runId?: string };
  emit: (step: AgentLoopStep) => void;
}

/** Use the same async discovery and call contract for both workflow hosts.
 * The function form of runScript runs locally, without loading MJS or starting a Worker. */
export function bindWorkflowTools(host: ScriptTools, signal?: AbortSignal): ScriptContext<unknown>['tools'] {
  const invoke = <T>(script: (context: ScriptContext<undefined>) => Promise<T>) => runScript({ tools: host, signal, script });
  return {
    list: () => invoke(({ tools }) => tools.list()),
    search: query => invoke(({ tools }) => tools.search(query)),
    describe: name => invoke(({ tools }) => tools.describe(name)),
    call: (name, arguments_) => invoke(({ tools }) => tools.call(name, arguments_)),
  };
}

export function workflowCancelled(input: AgentLoopInput, context: AgentWorkflowToolOptions['context']): boolean {
  return input.signal?.aborted === true || context.runtime?.signal?.cancelled === true ||
    context.runCancellation?.has(input.runId ?? '') === true || context.conversationCancellation?.has(input.conversationId) === true;
}

function childTool({ input, context, emit }: AgentWorkflowToolOptions) {
  return {
    name: RUN_CHILD_AGENT_ID,
    description: RUN_CHILD_AGENT_DESCRIPTION,
    schema: workflowChildSchema,
    async execute(arguments_: unknown, signal: AbortSignal | undefined, index: number) {
      const options = workflowChildSchema.parse(arguments_);
      const { runtime } = context;
      const { profileId, prompt = input.message } = options;
      const background = options.background === undefined && !context.backgroundTasks ? false : parseBackground(options.background);
      // The scoped runtime observes the parent cancellation markers. Detached work must use the independent host runner when available.
      const runChildAgent = background ? context.runChildAgent ?? runtime?.runChildAgent : runtime?.runChildAgent ?? context.runChildAgent;
      const local = !options.nodeId && (runChildAgent || context.runLocalAgent);
      const runId = options.runId ?? (local ? runtime?.allocateChildRunId?.() : undefined);
      let conversationId = options.conversationId ?? (local ? `${input.conversationId}:child:${profileId}:${runId ?? index}` : undefined);
      const parentRunId = context.runId ?? context.activeToolRunId ?? input.runId;
      const parentCallId = context.invocationId ?? context.activeToolCallId ?? (parentRunId ? 'workflow' : undefined);
      const checkCancelled = () => {
        if (workflowCancelled(input, context)) throw new Error('Agent workflow cancelled during child agent run');
      };
      const progress = (status: string, extra?: Record<string, unknown>) => {
        emit({ type: 'thinking', data: { status, profileId, conversationId, ...extra } });
      };
      const steps: AgentLoopStep[] = [];
      try {
        const result = await delegateChildAgent(
          {
            ...context,
            runChildAgent,
            orchestration: runtime?.orchestration ?? context.orchestration,
            operationSignal: signal,
            activeToolConversationId: input.conversationId,
            activeToolRunId: parentRunId,
            activeToolCallId: parentCallId === undefined ? undefined : `${parentCallId}:child:${index}`,
          },
          { profileId, prompt, context: options.context, nodeId: options.nodeId, conversationId, runId, background },
          {
            checkCancelled,
            started(id) {
              conversationId = id;
              progress('child-agent-started');
            },
            step(step) {
              checkCancelled();
              steps.push(step);
              progress('child-agent-step', { step });
            },
          },
        );
        if ('taskId' in result) return result;
        progress('child-agent-completed');
        return { ...result, summary: truncateToolSummary(result.text), profileId, conversationId, steps };
      } catch (error) {
        const failure = safeErrorFromUnknown(error, { fallback: 'Child agent execution failed' });
        progress('child-agent-failed', { error: failure.message });
        throw failure;
      }
    },
  };
}

/** Only the child contract is shared with model scripts. Resource operations remain workflow-scoped. */
export function createAgentWorkflowTools(options: AgentWorkflowToolOptions) {
  const { input, context, emit } = options;
  const { runtime, profile } = context;
  const isCancelled = () => workflowCancelled(input, context);
  const tools = [
    childTool(options),
    ...(runtime?.orchestration ? agentClientTools(createAgentClient(runtime.orchestration), isCancelled) : []),
  ];
  const definitionId = profile?.id ?? input.conversationId;
  const permission = (name: string) => createToolPermissionCheck(context, definitionId)(name);
  const available = (name: string) =>
    (name !== RUN_CHILD_AGENT_ID ||
      canRunChildAgent({ ...context, runChildAgent: runtime?.runChildAgent ?? context.runChildAgent, orchestration: runtime?.orchestration ?? context.orchestration })) &&
    !isToolDisabled(disabledToolNames(profile?.toolPolicy, context.tools), name) && permission(name) !== 'deny';
  const lookup = (name: string) => tools.find(tool => tool.name === name && available(name));
  let childSequence = 0;

  async function execute(name: string, arguments_: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (isCancelled()) throw new Error('Agent workflow cancelled');
    const tool = lookup(name);
    if (!tool) throw new Error(`Unknown script tool: ${name}`);
    let call = normalizePendingToolCall({ found: true, toolId: name, parameters: arguments_, originalText: '' });
    if (call.argumentError) throw new Error(call.argumentError);
    tool.schema.parse(call.parameters);
    // Reserve in dispatch order: concurrent approvals may finish in a different order on replay.
    const childIndex = childSequence;
    if (name === RUN_CHILD_AGENT_ID) childSequence += 1;
    if (context.storage && context.tools) {
      const runId = context.runId ?? context.activeToolRunId ?? input.runId ?? input.conversationId;
      const turnId = input.backgroundDelivery?.occurrenceId ?? input.persistedUserMessage?.turnId ?? runId;
      const gate = gateToolCallsWithPreToolUse(
        { ...context, storage: context.storage, tools: context.tools },
        context.agentToolLoop,
        definitionId,
        input.conversationId,
        turnId,
        runId,
        runId,
        [call],
        signal,
      );
      let next = await gate.next();
      while (!next.done) {
        // No assistant call was written for a workflow operation. Stop before
        // the model gate would persist a standalone denied tool result.
        if (next.value.type === 'tool') {
          await gate.return([]);
          throw new Error(`Workflow tool denied: ${name}`);
        }
        emit(next.value);
        next = await gate.next();
      }
      if (!next.value[0]) throw new Error(`Workflow tool denied: ${name}`);
      call = next.value[0];
    } else if (permission(name) !== 'allow' || context.hooks?.hasHooks('PreToolUse')) {
      throw new Error(`Workflow tool requires a host permission gate: ${name}`);
    }
    signal?.throwIfAborted();
    if (isCancelled()) throw new Error('Agent workflow cancelled');
    if (!available(name)) throw new Error(`Unknown script tool: ${name}`);
    // Re-parse after PreToolUse: a hook can rewrite parameters, not the target.
    return tool.execute(call.parameters, signal, childIndex);
  }

  return {
    list: () => tools.filter(tool => available(tool.name)).map(({ name, description }) => ({ name, description })),
    get(name) {
      const tool = lookup(name);
      return tool ? { name, description: tool.description } : undefined;
    },
    async describe(name, signal) {
      signal.throwIfAborted();
      const tool = lookup(name);
      if (!tool) return undefined;
      if (name !== RUN_CHILD_AGENT_ID) return { name, description: tool.description, parameters: toolSchemaToJsonSchema(tool.schema) };
      const orchestration = runtime?.orchestration ?? context.orchestration;
      const workload = !context.sendRpcToNode && !!orchestration && await supportsAgentWorkload(orchestration, signal);
      const parameters = childAgentParameters(workflowChildSchema, { ...context, orchestration }, workload);
      return { name, description: tool.description, parameters };
    },
    async call(name, arguments_, signal?: AbortSignal) {
      if (!signal || !input.signal || input.signal === signal) return execute(name, arguments_, signal ?? input.signal);
      const linked = linkAbortSignals(signal, input.signal);
      try {
        return await execute(name, arguments_, linked.signal);
      } finally {
        linked.cleanup();
      }
    },
  } satisfies ScriptTools;
}
