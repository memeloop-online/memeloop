import type { WorkflowContext } from '../../types.js';
import { getRegisteredAgentDefinition, resolveWorkflowHost } from '../profileRunner.js';
import type { AgentDefinition } from '../types.js';
import { workflowRunSettings } from '../workflowCapabilities.js';
import type { WorkflowCompactionPolicy } from './workflowCompaction.js';

/** Select the turn's workflow without re-reading the conversation definition or starting a turn. */
export async function resolveIdleCompaction(
  context: WorkflowContext,
  definition: AgentDefinition,
  conversationId: string,
): Promise<WorkflowCompactionPolicy> {
  const profile = getRegisteredAgentDefinition(context, definition.id) ?? definition;
  const host = resolveWorkflowHost(context, profile);
  const provider = await host?.resolveCompaction?.({ profile, conversationId, scriptPolicy: context.loopScriptPolicy });
  if (!provider) throw new Error('The selected workflow does not support an idle handoff');
  const { capabilities, createCompactionPolicy } = provider;
  const settings = await workflowRunSettings(capabilities, profile, context.getWorkflowSettings);
  const policy = await createCompactionPolicy(settings);
  if (typeof policy?.manual !== 'function') throw new TypeError('The selected workflow does not support an idle handoff: expected a manual function');
  return policy;
}
