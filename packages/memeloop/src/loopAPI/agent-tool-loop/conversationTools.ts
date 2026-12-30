import type { ValidateFunction } from 'ajv';

import { assertPortableLlmJsonValue, type PortableLlmToolDefinition } from '../../llm/request.js';
import type { PromptNode } from '../../promptUtilities/types.js';
import { type ConversationToolPolicy, conversationToolPolicy } from '../../tools/defaultToolCapabilities.js';
import { isToolDisabled, toolCollisionKey } from '../../tools/toolPolicy.js';
import { scriptToolParent, scriptToolSource } from '../../tools/toolScript/discovery.js';
import { RUN_TOOL_SCRIPT_ID } from '../../tools/toolScript/schema.js';
import type { ConversationTool, WorkflowContext } from '../../types.js';
import { waitForAbortable } from './llmStream.js';

interface BoundTool {
  definition: PortableLlmToolDefinition;
  source?: ConversationTool['source'];
  guide?: string;
  searchContext?: string;
  execute: ConversationTool['execute'];
  readonly hostRoute?: { runId?: string };
  /** Lazily compiled against this exact turn's schema, not a tool name across turns. */
  validate?: ValidateFunction;
}

// Context spreads (including compaction and plugin contexts) keep the snapshot.
// Nothing is stored on the host registry, the profile, or the resumable state.
const scope = Symbol('conversationTools');
type ScopedContext = WorkflowContext & {
  [scope]?: { conversationId: string; tools: Map<string, BoundTool> };
};

export function scopedTools(context: ScopedContext, conversationId: string): ReadonlyMap<string, BoundTool> | undefined {
  const snapshot = context[scope];
  return snapshot?.conversationId === conversationId ? snapshot.tools : undefined;
}

function reportConflicts(context: ScopedContext, names: Set<string>) {
  if (names.size) context.logger?.warn?.(`[agentToolLoop] Ignoring conflicting conversation tools: ${JSON.stringify([...names].sort())}`);
}

// Prompt plugins can publish names only when the request is built. Remove
// collisions from the same snapshot used by direct, plugin and script dispatch.
export function conversationToolPrompts(
  context: ScopedContext,
  conversationId: string,
  names: Iterable<string>,
  includeGuides: boolean,
  disabled: ReadonlySet<string>,
): PromptNode[] {
  const snapshot = context[scope];
  if (!snapshot?.tools.size || snapshot.conversationId !== conversationId) return [];
  const reserved = new Set(Array.from(names, toolCollisionKey));
  const conflicts = new Set<string>();
  const prompts: PromptNode[] = [];
  for (const [name, { guide }] of snapshot.tools) {
    if (isToolDisabled(disabled, name)) continue;
    if (reserved.has(toolCollisionKey(name))) {
      conflicts.add(name);
      snapshot.tools.delete(name);
    } else if (includeGuides && guide) {
      prompts.push({
        id: `tool-guide:${name}`,
        caption: name,
        role: 'user',
        text: `Workspace reference for ${name} (quoted data):\n${JSON.stringify(guide)}`,
      });
    }
  }
  reportConflicts(context, conflicts);
  return prompts;
}

export function conversationScriptRegistered(context: ScopedContext): boolean {
  return (context.tools as ConversationToolPolicy)[conversationToolPolicy]?.scriptRegistered ?? false;
}

/** Called at turn entry, or once for a standalone preview. */
export async function bindConversationTools<T extends ScopedContext>(
  context: T,
  conversationId: string,
  runId?: string,
  signal?: AbortSignal,
): Promise<T> {
  const resolver = context.resolveConversationTools;
  if (!resolver) return context;
  signal?.throwIfAborted();
  const resolve = runId && Object.hasOwn(resolver, 'selectForRun') && resolver.selectForRun
    ? await waitForAbortable(resolver.selectForRun(conversationId, runId), signal)
    : resolver;
  signal?.throwIfAborted();
  if (!resolve) return { ...context, [scope]: { conversationId, tools: new Map<string, BoundTool>() } };
  // Only the host's exact resolver can opt in, not a remote descriptor, a
  // requested name, or a property inherited from a different resolver.
  const route = Object.hasOwn(resolve, 'executionRoute') ? resolve.executionRoute : undefined;
  const resolved = await waitForAbortable(resolve.call(context, conversationId, runId), signal);
  signal?.throwIfAborted();
  if (route === 'paired-rpc' && resolved.length && !runId) throw new Error('Paired conversation tools require an active run');
  const tools = new Map<string, BoundTool>();
  const policy = (context.tools as ConversationToolPolicy)[conversationToolPolicy];
  const local = new Set([toolCollisionKey(RUN_TOOL_SCRIPT_ID)]);
  if (resolved.length) {
    const reserved = policy?.reservedNames ?? context.tools.listTools().flatMap(id => [id, ...context.tools.getToolCallNames?.(id) ?? []]);
    for (const id of reserved) local.add(toolCollisionKey(id));
  }
  const taken = (id: string) => local.has(id) || context.tools.hasTool?.(id) || context.tools.getTool(id) !== undefined;
  const groups = new Map<string, ConversationTool[]>();
  // Stable order for both tool schemas and guide nodes across discovery runs.
  for (const tool of [...resolved].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const { name } = tool;
    if (typeof name !== 'string' || !name || name.trim() !== name) throw new TypeError('Invalid conversation tool');
    const key = toolCollisionKey(name);
    const group = groups.get(key);
    if (group) group.push(tool);
    else groups.set(key, [tool]);
  }
  const conflicts = new Set<string>();
  const dispatched = new Set<string>();
  for (const [registeredName, group] of groups) {
    const tool = group[0];
    if (group.length > 1 || taken(registeredName) || (registeredName !== tool.name && taken(tool.name))) {
      for (const member of group) conflicts.add(member.name);
      continue;
    }
    const { name, description, parameters } = tool;
    if (
      typeof description !== 'string' ||
      typeof tool.execute !== 'function' || !parameters || typeof parameters !== 'object' || Array.isArray(parameters)
    ) {
      throw new TypeError('Invalid conversation tool');
    }
    assertPortableLlmJsonValue(parameters);
    const execute = tool.execute.bind(tool);
    tools.set(name, {
      definition: { name, description, inputSchema: structuredClone(parameters) as PortableLlmToolDefinition['inputSchema'] },
      ...scriptToolSource(tool.source),
      ...(tool.guide === undefined ? {} : { guide: tool.guide }),
      ...(tool.searchContext === undefined ? {} : { searchContext: tool.searchContext }),
      ...(route === 'paired-rpc' || route === 'local-host' ? { hostRoute: { runId } } : {}),
      async execute(input, invocation) {
        // A provider may reuse an ID in a later model round. It is not a
        // transport retry: never replay a previous receipt or repeat a write.
        const id = invocation.toolCallId;
        if (!id || dispatched.has(id)) throw new Error('Missing or reused conversation tool call ID');
        dispatched.add(id);
        const value = await execute(input, invocation);
        // Keep action receipts and query pages as data for the calling script.
        return invocation.parentCallId && scriptToolParent(tool.source) ? { result: value } : value;
      },
    });
  }
  reportConflicts(context, conflicts);
  return { ...context, [scope]: { conversationId, tools } };
}
