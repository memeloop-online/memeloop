import { type WorkflowContext, checkPermission, disabledBuiltinToolIds, evaluateToolAdmission, mergePermissionSets, type ToolAdmissionPolicy, upgradeToolExclusions } from 'memeloop';

const readTool = 'file-read';

/** A grant for submitArtifact alone must never confer local file access. */
export async function assertArtifactReadAllowed(
  context: WorkflowContext,
  registeredFileRead: unknown,
  admission: ToolAdmissionPolicy | undefined,
  conversationId: string,
  path: string,
  signal?: AbortSignal,
): Promise<void> {
  const denied = new Error('Artifact import requires file-read permission');
  signal?.throwIfAborted();
  if (admission && evaluateToolAdmission(admission, {
    spec: { toolRef: { kind: 'Tool', name: readTool }, effect: context.tools.getToolEffect?.(readTool) ?? 'execute' },
  }).action !== 'allow') throw denied;
  const conversation = await context.storage.getConversationMeta(conversationId);
  if (!conversation?.definitionId || upgradeToolExclusions(conversation.disabledTools).includes(readTool)) throw denied;
  const { definitionId } = conversation;
  const definition = await context.resolveAgentDefinition?.(definitionId, { conversationId, signal });
  if (!definition || disabledBuiltinToolIds(definition).has(readTool)) throw denied;

  // Same order as Core's tool-use gate. A separate read requiring approval
  // cannot inherit approval of the outer submitArtifact call.
  const permissions = context.agentToolLoop?.toolPermissions;
  const agent = permissions?.perAgent?.[definitionId];
  const merged = mergePermissionSets([{
    source: 'artifact-read',
    rules: [
      { toolPattern: '*', action: agent?.default ?? permissions?.default ?? 'allow' },
      ...[...(agent?.rules ?? []), ...(permissions?.rules ?? [])].map(({ pattern, action }) => ({ toolPattern: pattern, action })),
    ],
  }]);
  if (checkPermission(readTool, merged) !== 'allow') throw denied;
  if (context.hooks?.hasHooks('PreToolUse')) {
    const result = await context.hooks.executeHooks('PreToolUse', { ...context, operationSignal: signal }, {
      toolId: readTool, parameters: { path }, conversationId,
    });
    if (!result.allowed || result.modified || result.permissionAction === 'ask' || result.permissionAction === 'deny') throw denied;
  }
  signal?.throwIfAborted();
  if (
    typeof registeredFileRead !== 'function' || context.tools.getTool(readTool) !== registeredFileRead ||
    !context.tools.canCallFromScript?.(readTool, { path }) || context.conversationCancellation?.has(conversationId)
  ) throw denied;
}
