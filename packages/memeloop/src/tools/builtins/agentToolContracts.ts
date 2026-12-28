import { z } from 'zod';

import { backgroundOptionSchema, type BackgroundResume } from '../../agent-management/backgroundTasks.js';
import type { ToolSchemaWithSafeParse } from '../defineToolTypes.js';

export const RUN_CHILD_AGENT_ID = 'agent-delegate';

export type AgentDelegateParameters = {
  prompt: string;
  context?: string;
  profileId?: string;
  background?: boolean | BackgroundResume;
};

/** Shared model inputs only. Routing and checkpoint identities belong to capable hosts. */
export const agentDelegateArguments = z.strictObject({
  prompt: z.string().trim().min(1).meta({ title: 'Task description', description: 'The task to delegate to the child.' }),
  context: z.string().optional().meta({ title: 'Additional context', description: 'Extra context to pass to the child with the task.' }),
  profileId: z.string().trim().min(1).optional().meta({
    description: 'Child profile. Omit to inherit the parent profile; supply it explicitly if the parent has no bound profile.',
  }),
  background: z.union([
    z.boolean(),
    z.strictObject({ resume: z.string().min(1).max(4096).regex(/\S/u), yield: z.boolean().optional() }),
  ]).optional().meta({ description: backgroundOptionSchema.description }),
}).meta({
  title: RUN_CHILD_AGENT_ID,
  description: 'Delegate one task to a new child conversation. Use separate calls for independent tasks.',
  examples: [{ prompt: 'Check the database migration.', profileId: 'reviewer' }],
});

// Keep concrete Zod types on the implementation side of the package boundary.
export const agentDelegateToolSchema: ToolSchemaWithSafeParse<AgentDelegateParameters> = agentDelegateArguments;

export function formatAgentDelegatePrompt({ prompt, context }: Pick<AgentDelegateParameters, 'prompt' | 'context'>): string {
  return context ? `${prompt}\n\n<context>\n${context}\n</context>` : prompt;
}
