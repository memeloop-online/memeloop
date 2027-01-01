import {
  defaultAdmissionPolicyForTrustClass,
  type HookRegistry,
  matchPattern,
  type ScriptTrustClass,
  type ToolAdmissionPolicy,
  type ToolOperationEffect,
  validateToolParameters,
} from 'memeloop';

export interface LocalToolApprovalBroker {
  requestApproval(request: {
    toolName: string;
    effect: ToolOperationEffect;
    conversationId: string;
    parameters: Record<string, unknown>;
    reason: string;
    signal?: AbortSignal;
  }): Promise<{
    approvalId: string;
    actor: string;
    decidedAt: string;
    decision: 'allow' | 'deny';
    reason?: string;
  }>;
}

export interface LocalToolExecutionOptions {
  admission?: ToolAdmissionPolicy;
  approvalBroker?: LocalToolApprovalBroker;
}

export function localToolDecision(policy: ToolAdmissionPolicy, name: string, effect: ToolOperationEffect) {
  return policy.rules?.find(rule => matchPattern(name, rule.toolPattern) && (!rule.effects || rule.effects.includes(effect))) ??
    { action: policy.defaultAction, reason: undefined };
}

/** Install after plugin hooks so approval covers their final arguments. Resolve
 * tools from the turn's registry, including runtime-owned builtin overrides. */
export function installLocalToolPolicy(
  hooks: HookRegistry,
  trust: ScriptTrustClass,
  options?: LocalToolExecutionOptions,
): void {
  const admission = options?.admission ?? defaultAdmissionPolicyForTrustClass(trust);
  hooks.registerOwnedHook('PreToolUse', async (context, data) => {
    const { toolId, parameters, conversationId } = data;
    if (
      typeof toolId !== 'string' || typeof conversationId !== 'string' ||
      !parameters || typeof parameters !== 'object' || Array.isArray(parameters)
    ) return { allowed: false, reason: 'Invalid tool request' };
    // Conversation-scoped tools use their authenticated owner and per-turn schema.
    if (typeof context.tools.getTool(toolId) !== 'function') return { allowed: true };
    const effect = context.tools.getToolEffect?.(toolId) ?? 'execute';
    const decision = localToolDecision(admission, toolId, effect);
    if (decision.action === 'deny') return { allowed: false, reason: decision.reason ?? 'Denied by host tool policy' };
    const schema = context.tools.getToolParameterSchema?.(toolId);
    if (schema && typeof schema === 'object' && !validateToolParameters(schema, parameters)) {
      return { allowed: false, reason: 'Tool arguments do not match the input schema' };
    }
    if (decision.action === 'allow') return { allowed: true };
    const broker = options?.approvalBroker;
    if (!broker) return { allowed: false, reason: 'No trusted tool approval broker configured' };
    const signal = context.operationSignal;
    signal?.throwIfAborted();
    const approval = await broker.requestApproval({
      toolName: toolId,
      effect,
      conversationId,
      parameters: structuredClone(parameters as Record<string, unknown>),
      reason: decision.reason ?? 'Host tool policy requires approval',
      signal,
    });
    signal?.throwIfAborted();
    if (
      approval?.decision !== 'allow' || !approval.actor?.trim() || !approval.approvalId?.trim() ||
      !Number.isFinite(Date.parse(approval.decidedAt))
    ) return { allowed: false, reason: 'Tool approval denied or invalid' };
    return { allowed: true };
  }, 'cli:local-tool-policy');
}
