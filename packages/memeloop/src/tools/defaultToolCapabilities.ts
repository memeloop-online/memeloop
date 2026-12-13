import type { AgentDefinition } from '../agent/types.js';
import type { LoopProfile, LoopScriptCapabilities } from '../loopAPI/types.js';
import { CONVERSATION_READ_TOOL_ID, CONVERSATION_SEND_TOOL_ID } from './builtins/conversationInbox.js';
import { GENERATE_IMAGE_TOOL_ID, UPDATE_AVATAR_TOOL_ID } from './builtins/imageTools.js';

type ToolSelection = Pick<LoopProfile, 'id' | 'tools' | 'agentTools' | 'plugins' | 'scriptReference'> & Pick<AgentDefinition, 'agentFrameworkConfig'>;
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

/** Inbox tools follow the admitted workflow; image defaults retain the bundled assistant selection. */
export function defaultHostToolIds(
  definition: ToolSelection,
  host: { conversationInbox?: unknown; imageTools?: unknown; workflowCapabilities?: LoopScriptCapabilities },
  respectSavedSelection = true,
): string[] {
  const script = definition.scriptReference;
  const defaultImageTools = definition.id === 'memeloop:general-assistant' &&
    (script === undefined || (script.kind === 'builtin' && script.id === 'builtin:agent-tool-loop/default'));
  const disabled = disabledBuiltinToolIds(definition);
  return [
    ...(host.conversationInbox && host.workflowCapabilities?.inbox === true ? [CONVERSATION_SEND_TOOL_ID, CONVERSATION_READ_TOOL_ID] : []),
    ...(host.imageTools && defaultImageTools ? [GENERATE_IMAGE_TOOL_ID, UPDATE_AVATAR_TOOL_ID] : []),
  ].filter(id => !respectSavedSelection || !disabled.has(id));
}

export function isConversationInboxDisabled(definition: ToolSelection): boolean {
  const disabled = disabledBuiltinToolIds(definition);
  return disabled.has(CONVERSATION_SEND_TOOL_ID) && disabled.has(CONVERSATION_READ_TOOL_ID);
}
