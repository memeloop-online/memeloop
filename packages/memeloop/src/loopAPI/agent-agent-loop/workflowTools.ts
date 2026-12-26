import { z } from 'zod';

import { linkAbortSignals } from '../../agent-management/abortSignals.js';
import { createAgentClient } from '../../orchestration/agentClient.js';
import { agentClientTools } from '../../orchestration/agentClientTools.js';
import { checkPermission } from '../../permission/index.js';
import { safeErrorFromUnknown } from '../../safeError.js';
import { runScript, type ScriptContext, type ScriptTools } from '../../scripts.js';
import { disabledToolNames, isToolDisabled } from '../../tools/toolPolicy.js';
import type { WorkflowContext } from '../../types.js';
import { buildLayeredPermissions, gateToolCallsWithPreToolUse, normalizePendingToolCall } from '../agent-tool-loop/toolUseGate.js';
import type { AgentDefinition, AgentLoopInput, AgentLoopRuntime, AgentLoopStep } from '../types.js';

export interface ChildAgentResult {
  profileId: string;
  conversationId: string;
  steps: AgentLoopStep[];
  text: string;
}

export interface AgentWorkflowToolOptions {
  input: AgentLoopInput;
  context: Partial<WorkflowContext> & { profile?: AgentDefinition; runtime?: Partial<AgentLoopRuntime> };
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

const child = z.strictObject({
  profileId: z.string().min(1),
  prompt: z.string().optional(),
  conversationId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
});

function stepText(step: AgentLoopStep): string | undefined {
  if (step.type !== 'message') return undefined;
  if (typeof step.data === 'string') return step.data;
  if (!step.data || typeof step.data !== 'object') return undefined;
  if ('type' in step.data && step.data.type === 'text-delta') {
    return 'text' in step.data && typeof step.data.text === 'string' ? step.data.text : undefined;
  }
  return 'content' in step.data && typeof step.data.content === 'string' ? step.data.content : undefined;
}

function childTool({ input, context, emit }: AgentWorkflowToolOptions) {
  const runtime = context.runtime;
  let sequence = 0;
  return {
    name: 'runChildAgent',
    description: 'Run one child profile with an optional prompt, conversationId and runId. Returns profileId, conversationId, steps and full text.',
    schema: child,
    async execute(arguments_: unknown, signal?: AbortSignal): Promise<ChildAgentResult> {
      if (!runtime?.runChildAgent) throw new Error('runChildAgent requires runtime.runChildAgent');
      const options = child.parse(arguments_);
      const { profileId, prompt = input.message } = options;
      const runId = options.runId ?? runtime.allocateChildRunId?.();
      const conversationId = options.conversationId ?? `${input.conversationId}:child:${profileId}:${runId ?? sequence++}`;
      const progress = (status: string, extra?: Record<string, unknown>) => {
        emit({ type: 'thinking', data: { status, profileId, conversationId, ...extra } });
      };
      const steps: AgentLoopStep[] = [];
      const chunks: string[] = [];
      progress('child-agent-started');
      try {
        const request = { profileId, prompt, conversationId, ...(signal ? { signal } : {}), ...(runId ? { runId } : {}) };
        for await (const step of runtime.runChildAgent(request)) {
          signal?.throwIfAborted();
          if (workflowCancelled(input, context)) throw new Error('Agent workflow cancelled during child agent run');
          steps.push(step);
          const text = stepText(step);
          if (text) chunks.push(text);
          progress('child-agent-step', { step });
        }
        signal?.throwIfAborted();
        if (workflowCancelled(input, context)) throw new Error('Agent workflow cancelled during child agent run');
      } catch (error) {
        const failure = safeErrorFromUnknown(error, { fallback: 'Child agent execution failed' });
        progress('child-agent-failed', { error: failure.message });
        throw failure;
      }
      progress('child-agent-completed');
      return { profileId, conversationId, steps, text: chunks.join('').trim() };
    },
  };
}

/** Workflow capabilities only. Do not add these to the model-facing tool registry. */
export function createAgentWorkflowTools(options: AgentWorkflowToolOptions) {
  const { input, context, emit } = options;
  const { runtime, profile } = context;
  const isCancelled = () => workflowCancelled(input, context);
  const tools = [
    ...(runtime?.runChildAgent ? [childTool(options)] : []),
    ...(runtime?.orchestration ? agentClientTools(createAgentClient(runtime.orchestration), isCancelled) : []),
  ];
  const definitionId = profile?.id ?? input.conversationId;
  const permission = (name: string) => checkPermission(name, buildLayeredPermissions(context.agentToolLoop, definitionId));
  const available = (name: string) => !isToolDisabled(disabledToolNames(profile?.toolPolicy, context.tools), name) && permission(name) !== 'deny';
  const lookup = (name: string) => tools.find(tool => tool.name === name && available(name));

  async function execute(name: string, arguments_: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (isCancelled()) throw new Error('Agent workflow cancelled');
    const tool = lookup(name);
    if (!tool) throw new Error(`Unknown script tool: ${name}`);
    let call = normalizePendingToolCall({ found: true, toolId: name, parameters: arguments_, originalText: '' });
    if (call.argumentError) throw new Error(call.argumentError);
    tool.schema.parse(call.parameters);
    if (context.storage && context.tools) {
      const runId = input.runId ?? input.conversationId;
      const turnId = input.persistedUserMessage?.turnId ?? runId;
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
    return tool.execute(call.parameters, signal);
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
      return tool ? { name, description: tool.description, parameters: z.toJSONSchema(tool.schema) } : undefined;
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
