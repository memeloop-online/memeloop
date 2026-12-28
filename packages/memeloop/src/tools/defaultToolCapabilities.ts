import type { AgentDefinition } from '../agent/types.js';
import type { LoopScriptCapabilities } from '../loopAPI/types.js';
import type { WorkflowContext } from '../types.js';
import { CONVERSATION_READ_TOOL_ID, CONVERSATION_SEND_TOOL_ID } from './builtins/conversationInbox.js';
import { GENERATE_IMAGE_TOOL_ID, UPDATE_AVATAR_TOOL_ID } from './builtins/imageTools.js';
import { SUBMIT_ARTIFACT } from './builtins/submitArtifact.js';

/** Name reservations survive profile filtering without exposing hidden implementations. */
export const conversationToolPolicy = Symbol('conversationToolPolicy');
export interface ConversationToolPolicy {
  [conversationToolPolicy]?: {
    reservedNames: readonly string[];
    scriptRegistered: boolean;
  };
}

type ToolSelection = Pick<AgentDefinition, 'toolPolicy'>;
const inboxTools = [CONVERSATION_SEND_TOOL_ID, CONVERSATION_READ_TOOL_ID];
const imageTools = [GENERATE_IMAGE_TOOL_ID, UPDATE_AVATAR_TOOL_ID];
const optionalTools = new Set([SUBMIT_ARTIFACT, ...inboxTools, ...imageTools]);

/** Optional adapters are selected by workflow policy, never by catalog enumeration. */
export function isOptionalHostTool(id: string): boolean {
  return optionalTools.has(id);
}

/** Explicit saved choices win over bundled defaults, including choices made in the prompt editor. */
export function disabledBuiltinToolIds(definition: ToolSelection): Set<string> {
  // This public selection contains actual tool IDs, not internal collision keys.
  return new Set(definition.toolPolicy?.disabledTools);
}

/** Legacy scripts opted in to both inbox tools by declaring inbox or calling freezeInbox. */
export function defaultHostToolIds(capabilities: LoopScriptCapabilities): readonly string[] {
  return capabilities.defaultTools?.filter(id => optionalTools.has(id)) ?? (capabilities.inbox ? inboxTools : []);
}

/** A legacy script may opt into the inbox by calling freezeInbox after registration. */
export function optionalHostToolIds(host: { conversationInbox?: unknown; imageTools?: unknown; importArtifact?: unknown }, capabilities: LoopScriptCapabilities): string[] {
  const defaults = defaultHostToolIds(capabilities);
  return [
    ...((host.importArtifact || host.imageTools) && defaults.includes(SUBMIT_ARTIFACT) ? [SUBMIT_ARTIFACT] : []),
    ...(host.conversationInbox ? inboxTools.filter(id => defaults.includes(id) || (capabilities.defaultTools === undefined && capabilities.inbox === undefined)) : []),
    ...(host.imageTools ? imageTools.filter(id => defaults.includes(id)) : []),
  ];
}

export function isConversationInboxDisabled(definition: ToolSelection): boolean {
  const disabled = disabledBuiltinToolIds(definition);
  return disabled.has(CONVERSATION_SEND_TOOL_ID) && disabled.has(CONVERSATION_READ_TOOL_ID);
}

/** The optional adapter, not the prompt compiler, owns capability checks. */
export async function unavailableHostTools(context: WorkflowContext, requested: ReadonlySet<string>): Promise<Set<string>> {
  const unavailable = new Set<string>();
  if (!context.importArtifact && !context.imageTools) unavailable.add(SUBMIT_ARTIFACT);
  if (!context.conversationInbox) for (const name of inboxTools) unavailable.add(name);
  if (!context.imageTools) {
    for (const name of imageTools) unavailable.add(name);
  } else if (requested.has(GENERATE_IMAGE_TOOL_ID) && await context.imageTools.canGenerateImage?.() === false) {
    unavailable.add(GENERATE_IMAGE_TOOL_ID);
  }
  return unavailable;
}
