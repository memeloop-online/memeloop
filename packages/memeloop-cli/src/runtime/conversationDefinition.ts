import { type AgentDefinition, type ConversationMeta, findPromptById, flattenPrompts, resolvePromptSource, validateAgentDefinition } from 'memeloop';

const PROJECT_MEMORY_ID = 'cli:project-memory';

/** Resolve local overrides without changing the persisted Persona or granting a new workflow. */
export function conversationDefinition(
  definition: AgentDefinition,
  conversation: Pick<ConversationMeta, 'instanceDelta' | 'disabledTools'> | null,
  denied: readonly string[],
  projectMemory?: string,
): AgentDefinition {
  const delta = conversation?.instanceDelta;
  const { id, name, description } = definition;
  // Validate the raw override before merging, even when the host policy would mask an invalid value.
  const overrides = delta && validateAgentDefinition({ ...delta, id, name, description });
  const effective: AgentDefinition = {
    ...definition,
    ...resolvePromptSource(definition, overrides, conversation?.disabledTools, denied),
    ...(overrides?.modelConfig && { modelConfig: overrides.modelConfig }),
  };

  const prompts = effective.contributions?.prompts;
  if (
    projectMemory && prompts && !findPromptById(prompts, PROJECT_MEMORY_ID) &&
    flattenPrompts(prompts).some(message => message.role === 'system' && message.content)
  ) {
    effective.contributions = {
      ...effective.contributions,
      prompts: [...prompts, { id: PROJECT_MEMORY_ID, caption: 'Project Memory', role: 'system', text: `--- Project Memory ---\n${projectMemory}`, source: [] }],
    };
  }
  return effective;
}
