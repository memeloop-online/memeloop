import { z } from 'zod';
import { initialConversationTitle } from '../agent-management/conversationTitle.js';
import { deduplicateConversationResources, isConversationResourceList } from '../conversation/events.js';

const toolId = 'conversation-update';
const description =
  'Change this conversation’s name, attached resources or local folder and Wiki defaults. Omit unchanged fields. Set folder or wiki to null to restore the device default. User-selected names are protected.';
const nameField = (maximum: number) => z.string().overwrite(value => initialConversationTitle(value, maximum).trim()).min(1);
const reference = { nodeId: z.string().min(1), name: z.string().optional() };
const resources = z.array(z.union([
  z.strictObject({ ...reference, type: z.literal('wiki'), workspaceId: z.string().min(1) }),
  z.strictObject({ ...reference, type: z.literal('folder'), path: z.string().min(1) }),
])).refine(isConversationResourceList, 'Invalid conversation resources').overwrite(deduplicateConversationResources);

/** Shared wire contract only. Hosts opt in and own persistence and manual-name protection. */
export const conversationUpdateTool = {
  toolId,
  displayName: 'Update conversation',
  description,
  parameters: z.strictObject({
    title: nameField(48).optional().describe('Descriptive task title, up to 48 characters.'),
    shortName: nameField(12).optional().describe('Independent participant name, up to 12 characters.'),
    folder: z.string().min(1).nullable().optional().describe('Existing directory from folder-list. Sets the default for file tools and new commands.'),
    wiki: z.string().min(1).nullable().optional().describe('workspaceId from wiki-list or wiki-create. Sets the default for tiddler tools.'),
    resources: resources.optional().describe(
      'Replace attached references without changing defaults. Read conversation-get first, keep existing entries when attaching, omit removed entries or send [] to clear.',
    ),
  }).refine(input => Object.values(input).some(value => value !== undefined), 'Provide at least one change')
    .meta({ title: toolId, description, minProperties: 1 }),
} as const;

const getDescription =
  'Inspect the current conversation, attached resources, selected working folder and Wiki, and device defaults. Discover alternatives with folder-list and wiki-list.';
export const conversationGetTool = {
  toolId: 'conversation-get',
  displayName: 'Inspect conversation',
  description: getDescription,
  parameters: z.strictObject({}).meta({ title: 'conversation-get', description: getDescription }),
} as const;
