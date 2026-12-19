import type { AgentDefinition } from '../agent/types.js';
import type { LoopProfile, LoopScriptCapabilities } from '../loopAPI/types.js';
import { CONVERSATION_READ_TOOL_ID, CONVERSATION_SEND_TOOL_ID } from './builtins/conversationInbox.js';
import { GENERATE_IMAGE_TOOL_ID, UPDATE_AVATAR_TOOL_ID } from './builtins/imageTools.js';

/** Name reservations survive profile filtering without exposing hidden implementations. */
export const conversationToolPolicy = Symbol('conversationToolPolicy');
export interface ConversationToolPolicy {
  [conversationToolPolicy]?: {
    reservedNames: readonly string[];
    scriptRegistered: boolean;
  };
}

type ToolSelection = Pick<LoopProfile, 'agentTools' | 'plugins'> & Pick<AgentDefinition, 'agentFrameworkConfig'>;
const inboxTools = [CONVERSATION_SEND_TOOL_ID, CONVERSATION_READ_TOOL_ID];
const imageTools = [GENERATE_IMAGE_TOOL_ID, UPDATE_AVATAR_TOOL_ID];
const optionalTools = new Map([
  [CONVERSATION_SEND_TOOL_ID, 'builtin:conversation-send'],
  [CONVERSATION_READ_TOOL_ID, 'builtin:conversation-inbox-read'],
  [GENERATE_IMAGE_TOOL_ID, 'builtin:generate-image'],
  [UPDATE_AVATAR_TOOL_ID, 'builtin:update-avatar'],
]);

/** Explicit saved choices win over bundled defaults, including choices made in the prompt editor. */
export function disabledBuiltinToolIds(definition: ToolSelection): Set<string> {
  const disabled = new Set((definition.agentTools ?? []).filter(tool => tool.enabled === false).map(tool => tool.toolId));
  const plugins = [...(definition.plugins ?? []), ...(definition.agentFrameworkConfig?.plugins ?? [])];
  for (const plugin of plugins) {
    if (plugin.enabled !== false) continue;
    if ('toolId' in plugin && typeof plugin.toolId === 'string') disabled.add(plugin.toolId);
    for (const [toolId, pluginId] of optionalTools) {
      if (plugin.id === pluginId) disabled.add(toolId);
    }
  }
  return disabled;
}

/** Legacy scripts opted in to both inbox tools by declaring inbox or calling freezeInbox. */
export function defaultHostToolIds(capabilities: LoopScriptCapabilities): readonly string[] {
  return capabilities.defaultTools?.filter(id => optionalTools.has(id)) ?? (capabilities.inbox ? inboxTools : []);
}

/** A legacy script may opt into the inbox by calling freezeInbox after registration. */
export function optionalHostToolIds(host: { conversationInbox?: unknown; imageTools?: unknown }, capabilities: LoopScriptCapabilities): string[] {
  const defaults = defaultHostToolIds(capabilities);
  return [
    ...(host.conversationInbox ? inboxTools.filter(id => defaults.includes(id) || (capabilities.defaultTools === undefined && capabilities.inbox === undefined)) : []),
    ...(host.imageTools ? imageTools.filter(id => defaults.includes(id)) : []),
  ];
}

export function isConversationInboxDisabled(definition: ToolSelection): boolean {
  const disabled = disabledBuiltinToolIds(definition);
  return disabled.has(CONVERSATION_SEND_TOOL_ID) && disabled.has(CONVERSATION_READ_TOOL_ID);
}
