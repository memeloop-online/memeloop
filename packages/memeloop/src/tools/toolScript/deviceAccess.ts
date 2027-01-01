import { upgradeToolExclusions } from '../../agent/storedToolExclusions.js';
import { createToolPermissionCheck, gateToolCallsWithPreToolUse, normalizePendingToolCall } from '../../loopAPI/agent-tool-loop/toolUseGate.js';
import type { ToolPolicy } from '../../promptUtilities/types.js';
import type { ScriptDeviceScope, ScriptTools } from '../../scripts.js';
import type { ToolInvocationContext, WorkflowContext } from '../../types.js';
import { evaluateApproval } from '../approval.js';
import { toolSchemaToJsonSchema } from '../schemaRegistry.js';
import { canonicalizeToolResult } from '../structuredToolResult.js';
import { disabledToolNames, isToolDisabled, toolHookBinding } from '../toolPolicy.js';
import { validateToolParameters } from '../validateToolParameters.js';

/** A group and its member can both have policies. An explicit denial wins;
 * one confirmation covers the same final tool and argument snapshot. */
function approvalForCall(context: WorkflowContext, policy: ToolPolicy | undefined, name: string, parameters: Record<string, unknown>) {
  let timeout: number | undefined;
  for (const id of Object.keys(policy?.options ?? {})) {
    const approval = toolHookBinding(policy, id)?.approval;
    if (!approval || approval.mode === 'auto') continue;
    if (id !== name && !context.tools.getToolCallNames?.(id).includes(name)) continue;
    const decision = evaluateApproval(approval, name, parameters);
    if (decision === 'deny') throw new Error('rpc_permission_denied');
    if (decision === 'pending') {
      const duration = approval.timeoutMs ?? 60_000;
      // 0 denotes no timeout in ToolApprovalBroker.
      if (!timeout || (duration && duration < timeout)) timeout = duration;
    }
  }
  return timeout;
}

/** Apply both the caller's and executor's own policies. No grant travels over the wire. */
export function scriptDeviceScope(
  context: WorkflowContext,
  definitionId: string,
  conversationId: string,
  disabled: ReadonlySet<string>,
  available: ScriptDeviceScope['allows'],
  caller?: ToolInvocationContext,
): ScriptDeviceScope & Required<Pick<ScriptDeviceScope, 'prepareCall'>> & {
  checkCurrent(name: string, parameters: Record<string, unknown>, signal: AbortSignal): Promise<ToolPolicy | undefined>;
} {
  const permission = createToolPermissionCheck(context, definitionId);
  function allowed(name: string, arguments_: Record<string, unknown> | undefined, excluded: ReadonlySet<string>) {
    const permits = (id: string) => !isToolDisabled(excluded, id) && permission(id) === 'allow';
    // Only the caller runs a script. An executor may allow file-read without
    // allowing a script interpreter, which is never remotely callable.
    if (!permits(name) || (caller && !permits('run-tool-script'))) return false;
    // Qualified Wiki operations are narrower spellings of their parent tool.
    for (const [kind, parent] of [['action', 'wiki-run-action'], ['query', 'wiki-run-query']]) {
      if ((name.startsWith(`wiki:${kind}:`) || name.startsWith(`wiki:${kind}#`)) && !permits(parent)) return false;
      if (name === parent && typeof arguments_?.title === 'string' && (!permits(`wiki:${kind}:${arguments_.title}`) || !permits(`wiki:${kind}#${arguments_.title}`))) return false;
    }
    return true;
  }
  const allows = (name: string, arguments_?: Record<string, unknown>) => allowed(name, arguments_, disabled) && available(name, arguments_);
  async function checkCurrent(name: string, parameters: Record<string, unknown>, signal: AbortSignal) {
    const meta = await context.storage.getConversationMeta?.(conversationId);
    if (meta?.lifecycle && meta.lifecycle.state !== 'active') throw new Error('rpc_permission_denied');
    const current = meta && await context.resolveAgentDefinition?.(meta.definitionId, { conversationId, signal });
    signal.throwIfAborted();
    const latest = disabledToolNames({
      disabledTools: [...current?.toolPolicy?.disabledTools ?? [], ...upgradeToolExclusions(meta?.disabledTools)],
    }, context.tools);
    if ((meta && context.resolveAgentDefinition && !current) || !allowed(name, parameters, latest)) throw new Error('rpc_permission_denied');
    return current?.toolPolicy;
  }
  return {
    conversationId,
    allows,
    checkCurrent,
    authorize: caller && context.authorizeScriptDevice
      ? async signal => context.authorizeScriptDevice?.({ ...caller, signal })
      : undefined,
    async prepareCall(name, arguments_, signal) {
      signal.throwIfAborted();
      if (!allows(name, arguments_)) throw new Error('rpc_permission_denied');
      const call = normalizePendingToolCall({ found: true, toolId: name, parameters: arguments_, originalText: '' });
      const gate = gateToolCallsWithPreToolUse(
        context,
        context.agentToolLoop,
        definitionId,
        conversationId,
        conversationId,
        caller?.runId ?? conversationId,
        name,
        [call],
        signal,
      );
      // Like a workflow call, this has no independent assistant message. Stop
      // before the gate would write a standalone denial to the conversation.
      let next = await gate.next();
      while (!next.done) {
        if (next.value.type === 'tool') {
          await gate.return([]);
          throw new Error('rpc_permission_denied');
        }
        next = await gate.next();
      }
      const accepted = next.value[0];
      if (!accepted || accepted.toolId !== name || !allows(name, accepted.parameters)) throw new Error('rpc_permission_denied');
      if (caller) await checkCurrent(name, accepted.parameters, signal);
      return accepted.parameters;
    },
  };
}

/** Optional adapter for hosts whose local execution registry owns admission and cancellation. */
export async function resolveRegistryScriptTools(input: {
  context: WorkflowContext;
  conversationId?: string;
  invocation: ToolInvocationContext;
  permits(name: string): boolean;
  check(): void;
}): Promise<ScriptTools | undefined> {
  const { context, conversationId, invocation } = input;
  const { tools } = context;
  const meta = conversationId ? await context.storage.getConversationMeta(conversationId) : null;
  if (meta?.lifecycle && meta.lifecycle.state !== 'active') return;
  const definition = meta && await context.resolveAgentDefinition?.(meta.definitionId, { conversationId, signal: invocation.signal });
  if (meta && !definition) return;
  input.check();
  const disabled = disabledToolNames({
    disabledTools: [...definition?.toolPolicy?.disabledTools ?? [], ...upgradeToolExclusions(meta?.disabledTools)],
  }, tools);
  const scope = scriptDeviceScope(
    context,
    definition?.id ?? 'paired-device',
    conversationId ?? invocation.conversationId,
    disabled,
    (name, arguments_) =>
      input.permits(name) && tools.canCallFromScript?.(name, arguments_) === true && typeof tools.getTool(name) === 'function' &&
      tools.getToolParameterSchema?.(name) !== undefined,
  );
  const summary = (name: string) => ({ name, description: tools.getToolMetadata?.(name)?.description });
  return {
    list: () => tools.listTools().filter(name => scope.allows(name)).map(summary),
    get: name => scope.allows(name) ? summary(name) : undefined,
    async describe(name) {
      return scope.allows(name) ? { ...summary(name), parameters: toolSchemaToJsonSchema(tools.getToolParameterSchema?.(name)) } : undefined;
    },
    async call(name, arguments_, signal) {
      const parameters = await scope.prepareCall(name, arguments_, signal);
      input.check();
      if (!scope.allows(name, parameters)) throw new Error('rpc_permission_denied');
      if (!validateToolParameters(tools.getToolParameterSchema?.(name), parameters)) throw new Error('invalid_tool_arguments');
      const currentPolicy = await scope.checkCurrent(name, parameters, signal);
      const timeoutMs = approvalForCall(context, currentPolicy ?? definition?.toolPolicy, name, parameters);
      if (timeoutMs !== undefined) {
        const { runtimeId, toolApprovals } = context;
        if (!runtimeId || !toolApprovals) throw new Error('rpc_permission_denied');
        input.check();
        const approvalId = `approval:${crypto.randomUUID()}`;
        const decision = await toolApprovals.requestApproval({
          approvalId,
          runtimeId,
          runId: invocation.runId ?? invocation.toolCallId ?? approvalId,
          conversationId: scope.conversationId,
          agentId: scope.conversationId,
          toolName: name,
          parameters,
          created: new Date(),
        }, { timeoutMs, signal });
        signal.throwIfAborted();
        if (decision !== 'allow') throw new Error('rpc_permission_denied');
        const latest = await scope.checkCurrent(name, parameters, signal);
        approvalForCall(context, latest, name, parameters);
      }
      input.check();
      if (!scope.allows(name, parameters)) throw new Error('rpc_permission_denied');
      const execute = tools.getTool(name) as ((parameters: Record<string, unknown>, invocation: ToolInvocationContext) => unknown) | undefined;
      if (typeof execute !== 'function') throw new Error('rpc_permission_denied');
      signal.throwIfAborted();
      const raw: unknown = await execute(parameters, invocation);
      signal.throwIfAborted();
      const result = canonicalizeToolResult(raw);
      if (result.isError) throw new Error('script_tool_failed');
      return result.payload ?? result.summary;
    },
  };
}
