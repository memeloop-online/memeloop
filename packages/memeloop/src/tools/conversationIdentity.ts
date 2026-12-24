import { z } from 'zod';
import { initialConversationTitle } from '../agent-management/conversationTitle.js';

const toolId = 'updateConversationIdentity';
const description = 'Set the current conversation title, short agent name, or both. User-selected names are protected. No image is needed.';
const nameField = (maximum: number) => z.string().overwrite(value => initialConversationTitle(value, maximum).trim()).min(1);

/** Shared wire contract only. Hosts opt in and own persistence and manual-name protection. */
export const conversationIdentityTool = {
  toolId,
  displayName: 'Update conversation identity',
  description,
  parameters: z.strictObject({
    title: nameField(48).optional().describe('Descriptive task title, up to 48 characters.'),
    shortName: nameField(12).optional().describe('Independent participant name, up to 12 characters.'),
  }).refine(input => input.title !== undefined || input.shortName !== undefined, 'Provide title or shortName')
    .meta({ title: toolId, description, minProperties: 1 }),
} as const;
