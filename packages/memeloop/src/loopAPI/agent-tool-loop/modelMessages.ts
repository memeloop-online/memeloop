import type { PromptPreviewEntryProvenance } from '../../agent-management/types.js';
import type { AgentDefinition } from '../../agent/types.js';
import { type AttachmentReference, type ChatMessage, getChatMessageParts, isContextCompactionSummary } from '../../conversation/index.js';
import { type PreparedModelRequest, prepareModelRequest, type ResolvedAgentModelRoute } from '../../llm/prepareModelRequest.js';
import type { PortableLlmFilePart, PortableLlmJsonValue, PortableLlmMessage, PortableLlmToolDefinition } from '../../llm/request.js';
import { PORTABLE_LLM_REQUEST_LIMITS } from '../../llm/request.js';
import { compilePromptTemplate } from '../../promptUtilities/promptConcat.js';
import { matchAllToolCallings } from '../../promptUtilities/responsePatternUtility.js';
import type { PromptNode } from '../../promptUtilities/types.js';
import { filterOldMessagesByDuration } from '../../promptUtilities/utilities.js';
import { GOAL_SYSTEM_PROMPT, GOAL_TOOL_ID, goalConfigSchema } from '../../tools/builtins/goal.js';
import { defaultHostToolIds, disabledBuiltinToolIds, isOptionalHostTool, unavailableHostTools } from '../../tools/defaultToolCapabilities.js';
import { toolSchemaToJsonSchema } from '../../tools/schemaRegistry.js';
import { RUN_TOOL_SCRIPT_DESCRIPTION, RUN_TOOL_SCRIPT_ID, runToolScriptSchema } from '../../tools/toolScript/schema.js';
import { hasScriptWorker } from '../../tools/toolScript/scriptWorker.js';
import type { AgentFrameworkContext, ResolveAgentDefinitionOptions } from '../../types.js';
import type { LoopProfile, LoopScriptCapabilities } from '../types.js';
import { normalizeWorkflowProfile, workflowHostId } from '../workflowProfile.js';
import { isModelMessage } from './boundedModelContext.js';
import { bindConversationTools, conversationScriptRegistered, conversationToolPrompts, registryFallbackName, scopedTools } from './conversationTools.js';
import { defaultWorkflowCapabilities } from './defaultWorkflow.js';
import { compileConversationInboxModelContent } from './inboxModelContent.js';

export type LlmRequestMessage = PortableLlmMessage;

export async function resolveAgentDefinitionModel(
  context: AgentFrameworkContext,
  definitionId: string,
  options?: ResolveAgentDefinitionOptions,
): Promise<AgentDefinition | null> {
  // The host resolver is the durable source of truth. A profile scoped into a
  // runner is only the startup snapshot needed to choose the loop; reusing it
  // here would silently pin prompt/model edits for the lifetime of that runner.
  // Resolve at turn/iteration boundaries so the next user or self-directed
  // round observes the latest persisted definition without requiring a
  // renderer or process restart.
  const resolved = context.resolveAgentDefinition
    ? await context.resolveAgentDefinition(definitionId, options)
    : null;
  if (resolved) return normalizeWorkflowProfile(resolved);
  const activeProfile = (context as AgentFrameworkContext & { profile?: LoopProfile }).profile;
  if (activeProfile?.id === definitionId) {
    return {
      ...normalizeWorkflowProfile(activeProfile),
      systemPrompt: activeProfile.systemPrompt ?? '',
      tools: activeProfile.tools ?? [],
      version: activeProfile.version ?? '1',
    };
  }
  const definition = context.agentProfiles?.getAgentProfile(definitionId)?.protocolDef ??
    await context.storage.getAgentDefinition(definitionId);
  return definition && normalizeWorkflowProfile(definition);
}

/** Conversation ids are opaque. Only explicit durable metadata may select a definition. */
export async function inferDefinitionId(
  storage: AgentFrameworkContext['storage'],
  conversationId: string,
): Promise<string> {
  const meta = await storage.getConversationMeta(conversationId);
  if (meta?.definitionId) return meta.definitionId;
  throw new Error(`conversation '${conversationId}' has no explicit definitionId`);
}

interface LlmPromptProjection {
  messages: PortableLlmMessage[];
  modelTools: PortableLlmToolDefinition[];
  scriptTools: ReadonlySet<string>;
  provenance: PromptPreviewEntryProvenance[];
  goalScoped: boolean;
}

async function resolveRequestCapabilities(context: AgentFrameworkContext, definition: AgentDefinition): Promise<LoopScriptCapabilities> {
  return context.workflowCapabilities ??
    await context.loopRegistry?.getLoop(workflowHostId(definition))?.resolveCapabilities?.({
      profile: definition,
      scriptPolicy: context.loopScriptPolicy,
    }) ?? (definition.scriptReference ? {} : defaultWorkflowCapabilities);
}

async function buildLlmPromptProjection(
  context: AgentFrameworkContext,
  definition: AgentDefinition,
  history: ChatMessage[],
  capabilities: LoopScriptCapabilities,
  signal?: AbortSignal,
  inputText?: string,
  contributions?: (modelTools: readonly PortableLlmToolDefinition[], includeGuides: boolean) => PromptNode[],
): Promise<LlmPromptProjection> {
  signal?.throwIfAborted();
  const fw = normalizeWorkflowProfile(definition).agentFrameworkConfig;
  // Inbox deliveries are quoted conversation data, not a new user turn.
  const latestUser = [...history].reverse().find(message => message.role === 'user' && message.metadata?.conversationInbox === undefined);
  const goal = inputText === undefined && latestUser && context.goals && capabilities.goal === true && !disabledBuiltinToolIds(definition).has(GOAL_TOOL_ID)
    ? await context.goals.get(latestUser.conversationId)
    : null;
  // Supplements have their own durable user roots but still belong to the target run.
  const round = goal?.status === 'active' ? goal.pendingRound : undefined;
  const goalPrompt: PromptNode | undefined = round && (
      round.turnId === latestUser?.turnId ||
      (round.runId !== undefined && round.runId === latestUser?.metadata?.supplementToRunId)
    )
    ? { id: 'builtin:goal', caption: 'Goal', source: [], role: 'system', text: capabilities.goalPolicy?.systemPrompt ?? GOAL_SYSTEM_PROMPT }
    : undefined;
  const maxHistoryAgeMs = context.agentToolLoop?.maxHistoryAgeMs ?? 0;
  const modelHistory = history.filter(isModelMessage);
  const historyForPrompt = maxHistoryAgeMs > 0
    ? filterOldMessagesByDuration(modelHistory, maxHistoryAgeMs)
    : modelHistory;
  const historyMessages: PortableLlmMessage[] = [];
  const historyProvenance: PromptPreviewEntryProvenance[] = [];
  const attachmentBudget = { totalBytes: 0 };
  for (const message of historyForPrompt) {
    signal?.throwIfAborted();
    historyMessages.push(
      await chatMessageToModelMessage(
        context,
        message,
        attachmentBudget,
        signal,
        message.turnId !== latestUser?.turnId || inputText !== undefined,
      ),
    );
    const point = message.role === 'agent' && message.metadata?.workflowInput;
    historyProvenance.push(
      typeof point === 'string'
        ? {
          source: 'prompt',
          promptPath: [{ id: point, caption: point }],
          messageId: message.messageId,
        }
        : {
          source: isContextCompactionSummary(message)
            ? 'context-compaction-summary'
            : message.role === 'tool'
            ? 'tool'
            : 'conversation-message',
          messageId: message.messageId,
        },
    );
  }

  reconcileNativeToolHistory(historyMessages, historyProvenance);

  // A saved empty template is intentional. Only legacy definitions without a
  // template import their text as a node, through the same compiler as MJS.
  const prompts: PromptNode[] = fw?.prompts ?? (definition.systemPrompt.trim()
    ? [{ id: 'system', role: 'system', text: definition.systemPrompt }]
    : []);
  // Plugins can edit their working copy, never the frozen profile.
  const disabled = disabledBuiltinToolIds(definition);
  const template = structuredClone({ prompts, plugins: (fw?.plugins ?? []).filter(plugin => !disabled.has(plugin.toolId)) });
  // A coordinator freezes the workflow's instructions in the admitted turn.
  // Only native hosts without such a snapshot supply an ephemeral system node.
  if (goalPrompt && capabilities.toolDisclosure !== 'script' && !round?.instructions) template.prompts.push(goalPrompt);
  const compiled = await compilePromptTemplate(
    { agentFrameworkConfig: { ...template, promptTrees: fw?.promptTrees } },
    historyForPrompt,
    { ...context, workflowCapabilities: { ...capabilities, promptTemplate: capabilities.promptTemplate ?? defaultWorkflowCapabilities.promptTemplate } },
    contributions,
  );
  signal?.throwIfAborted();
  // Guides and examples are conversation data. System instructions (including
  // a retained compaction summary) must precede them, with their sources intact.
  const messages = [...parsePromptMessages(compiled.flatPrompts), ...historyMessages];
  const provenance = [...compiled.provenance, ...historyProvenance];
  const prefix: number[] = [];
  const body: number[] = [];
  messages.forEach((message, index) => (message.role === 'system' ? prefix : body).push(index));
  const order = [...prefix, ...body];
  return {
    messages: order.map(index => messages[index]),
    modelTools: compiled.modelTools,
    scriptTools: compiled.scriptTools,
    goalScoped: goalPrompt !== undefined,
    provenance: order.map(index => provenance[index]),
  };
}

/** Repair only the wire projection after history selection; durable messages stay intact. */
function reconcileNativeToolHistory(
  messages: PortableLlmMessage[],
  provenance: PromptPreviewEntryProvenance[],
): void {
  const retained = new Set<object>();
  const pending = new Map<string, { toolName: string }>();
  for (const message of messages) {
    // Results must belong to the immediately preceding assistant batch, never
    // a call from an older turn or one removed by compaction/history filtering.
    if (message.role !== 'tool') pending.clear();
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (message.role === 'assistant' && part.type === 'tool-call') {
        if (!pending.has(part.toolCallId)) pending.set(part.toolCallId, part);
      } else if (message.role === 'tool' && part.type === 'tool-result') {
        const call = pending.get(part.toolCallId);
        if (call && call.toolName === part.toolName) {
          retained.add(call);
          retained.add(part);
          pending.delete(part.toolCallId);
        }
      }
    }
  }
  let writeIndex = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    let projected = message;
    if (Array.isArray(message.content)) {
      const content = message.content.filter(part => (part.type !== 'tool-call' && part.type !== 'tool-result') || retained.has(part));
      if (content.length !== message.content.length) {
        if (content.length === 0) continue;
        projected = { ...message, content } as PortableLlmMessage;
      }
    }
    messages[writeIndex] = projected;
    provenance[writeIndex] = provenance[index];
    writeIndex += 1;
  }
  messages.length = writeIndex;
  provenance.length = writeIndex;
}

export async function buildLlmMessages(
  context: AgentFrameworkContext,
  definition: AgentDefinition,
  history: ChatMessage[],
  signal?: AbortSignal,
): Promise<PortableLlmMessage[]> {
  const capabilities = await resolveRequestCapabilities(context, definition);
  return (await buildLlmPromptProjection(context, definition, history, capabilities, signal)).messages;
}

function discoverHostTools(context: AgentFrameworkContext, capabilities: LoopScriptCapabilities) {
  const ids = new Set(defaultHostToolIds(capabilities));
  if (capabilities.toolDisclosure === 'script') {
    for (const id of context.tools.listTools()) {
      if (!isOptionalHostTool(id) && context.tools.canCallFromScript?.(id) && context.tools.getTool(id) !== undefined) ids.add(id);
    }
  }
  return ids;
}

/** Settings need names only. No history, provider route, credentials or plugin argument schemas. */
export async function conversationToolGroups(context: AgentFrameworkContext, conversationId: string): Promise<string[]> {
  const definitionId = await inferDefinitionId(context.storage, conversationId);
  const definition = await resolveAgentDefinitionModel(context, definitionId, { conversationId });
  if (!definition) return [];
  const capabilities = await resolveRequestCapabilities(context, definition);
  const groups = discoverHostTools(context, capabilities);
  const missing = await unavailableHostTools(context, groups);
  if (!context.goals || !capabilities.goal) missing.add(GOAL_TOOL_ID);
  if (context.resolveConversationTools && context.resolveConversationTools.executionRoute !== 'paired-rpc') {
    const bound = await bindConversationTools(context, conversationId);
    for (const name of scopedTools(bound, conversationId)?.keys() ?? []) groups.add(name);
  }
  return [...groups].filter(name => !missing.has(name) && name !== RUN_TOOL_SCRIPT_ID);
}

/** Execution/preview entry point: one prompt projection and one request builder. */
export async function prepareAgentModelRequest(
  context: AgentFrameworkContext,
  definition: AgentDefinition,
  history: ChatMessage[],
  options: {
    route: ResolvedAgentModelRoute;
    conversationId: string;
    stream: boolean;
    signal?: AbortSignal;
    /** Ephemeral preview input appended after persistent effective history. */
    inputText?: string;
  },
): Promise<
  PreparedModelRequest & {
    provenance: PromptPreviewEntryProvenance[];
    /** Local only. Never serialized to a provider or saved in the request audit. */
    executionTools: readonly PortableLlmToolDefinition[];
    scriptTools: ReadonlySet<string>;
    acceptsCall: (name: string) => boolean;
  }
> {
  options.signal?.throwIfAborted();
  definition = normalizeWorkflowProfile(definition);
  if (context.resolveConversationTools && !scopedTools(context, options.conversationId)) {
    context = await bindConversationTools(context, options.conversationId, undefined, options.signal);
  }
  const capabilities = await resolveRequestCapabilities(context, definition);
  const disabledTools = disabledBuiltinToolIds(definition);
  if (!hasScriptWorker(context.createScriptWorker)) disabledTools.add(RUN_TOOL_SCRIPT_ID);
  const selected = new Set(definition.tools);
  const discover = capabilities.toolDisclosure === 'script' && !disabledTools.has(RUN_TOOL_SCRIPT_ID) &&
    (selected.has(RUN_TOOL_SCRIPT_ID) || context.tools.hasTool?.(RUN_TOOL_SCRIPT_ID) === true || conversationScriptRegistered(context));
  for (const id of [...disabledTools]) {
    for (const alias of context.tools.getToolCallNames?.(id) ?? []) disabledTools.add(alias);
  }
  for (const id of discover ? discoverHostTools(context, capabilities) : defaultHostToolIds(capabilities)) selected.add(id);
  const extensions = scopedTools(context, options.conversationId);
  const contributionNodes = (modelTools: readonly PortableLlmToolDefinition[], includeGuides: boolean) =>
    conversationToolPrompts(context, options.conversationId, [
      ...selected,
      ...disabledTools,
      GOAL_TOOL_ID,
      ...modelTools.map(tool => tool.name),
      ...(definition.agentTools ?? []).map(tool => tool.toolId),
      ...(definition.agentFrameworkConfig?.plugins ?? []).flatMap(plugin => typeof plugin.toolId === 'string' ? [plugin.toolId] : []),
    ], includeGuides && !discover);
  const projection = await buildLlmPromptProjection(
    context,
    definition,
    history,
    discover ? capabilities : { ...capabilities, toolDisclosure: 'native' },
    options.signal,
    options.inputText,
    contributionNodes,
  );
  const messages = projection.messages;
  const messagesWithInput = options.inputText === undefined
    ? messages
    : [...messages, { role: 'user' as const, content: options.inputText }];
  if (discover) {
    const dynamicNames = new Set(projection.modelTools.map(tool => tool.name));
    for (const plugin of definition.agentFrameworkConfig?.plugins ?? []) {
      if (!plugin.toolId || plugin.enabled === false || disabledTools.has(plugin.toolId)) continue;
      const names = context.tools.getToolCallNames?.(plugin.toolId) ?? [];
      if (names.length) selected.delete(plugin.toolId);
      for (const name of names) {
        if (!dynamicNames.has(name)) selected.add(name);
      }
    }
  }
  const requested = new Set([...selected, ...projection.modelTools.map(tool => tool.name)].filter(name => !disabledTools.has(name)));
  const missing = await unavailableHostTools(context, requested);
  const available = (name: string) => name !== GOAL_TOOL_ID && !disabledTools.has(name) && !missing.has(name);
  const toolNames = [...selected].filter(available);
  if (projection.goalScoped) toolNames.push(GOAL_TOOL_ID);
  const tools = mergeModelToolDefinitions(
    buildModelToolDefinitions(context, toolNames),
    projection.modelTools.filter(tool => available(tool.name)),
  );
  let offersExtension = false;
  if (extensions?.size) {
    for (const [name, tool] of extensions) {
      if (!available(name)) continue;
      tools.push(structuredClone(tool.definition));
      offersExtension = true;
    }
  }
  if (
    (discover || offersExtension || tools.some(tool => context.tools.canCallFromScript?.(tool.name) === true)) &&
    (context.tools.hasTool?.(RUN_TOOL_SCRIPT_ID) || (offersExtension && conversationScriptRegistered(context))) &&
    !disabledTools.has(RUN_TOOL_SCRIPT_ID) && !tools.some(tool => tool.name === RUN_TOOL_SCRIPT_ID)
  ) {
    tools.push(...buildModelToolDefinitions(context, [RUN_TOOL_SCRIPT_ID]));
  }
  // The provider sees a stable entry point. Only the host sees the exact
  // catalog for this iteration, including plugin and workspace capabilities.
  const scriptMode = discover && tools.some(tool => tool.name === RUN_TOOL_SCRIPT_ID);
  const advertised = scriptMode ? tools.filter(tool => tool.name === RUN_TOOL_SCRIPT_ID) : tools;
  const accepted = new Set(tools.map(tool => tool.name));
  const prepared = prepareModelRequest({
    route: options.route,
    messages: messagesWithInput,
    conversationId: options.conversationId,
    stream: options.stream,
    ...(advertised.length === 0 ? {} : { tools: advertised, toolChoice: 'auto' as const }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return {
    ...prepared,
    executionTools: tools,
    scriptTools: projection.scriptTools,
    acceptsCall: name =>
      !missing.has(name) && !disabledTools.has(name) && !disabledTools.has(registryFallbackName(name)) &&
      (!scriptMode || accepted.has(name)) && (name !== GOAL_TOOL_ID || projection.goalScoped),
    provenance: options.inputText === undefined
      ? projection.provenance
      : [...projection.provenance, { source: 'preview-input' }],
  };
}

function mergeModelToolDefinitions(
  staticTools: PortableLlmToolDefinition[],
  dynamicTools: PortableLlmToolDefinition[],
): PortableLlmToolDefinition[] {
  const tools = new Map(staticTools.map(tool => [tool.name, tool] as const));
  for (const tool of dynamicTools) {
    if (tools.has(tool.name)) {
      throw new Error(`Dynamic model tool conflicts with configured tool: ${tool.name}`);
    }
    tools.set(tool.name, tool);
  }
  return [...tools.values()];
}

function buildModelToolDefinitions(
  context: AgentFrameworkContext,
  toolNames: readonly string[],
) {
  return toolNames.map(name => {
    const registeredSchema = name === GOAL_TOOL_ID ? goalConfigSchema : name === RUN_TOOL_SCRIPT_ID ? runToolScriptSchema : context.tools.getToolParameterSchema?.(name);
    const description = name === RUN_TOOL_SCRIPT_ID ? RUN_TOOL_SCRIPT_DESCRIPTION : context.tools.getToolMetadata?.(name)?.description;
    return {
      name,
      ...(description ? { description } : {}),
      inputSchema: registeredSchema === undefined
        ? {
          type: 'object',
          additionalProperties: true,
        }
        : toolSchemaToJsonSchema(registeredSchema) as Record<string, PortableLlmJsonValue>,
    };
  });
}

function parsePromptMessages(value: unknown): PortableLlmMessage[] {
  if (!Array.isArray(value)) throw new Error('prompt plugin returned non-array flatPrompts');
  return value.map(message => {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      throw new Error('prompt plugin returned invalid model message');
    }
    const record = message as Record<string, unknown>;
    if (
      Object.keys(record).some(key => key !== 'role' && key !== 'content') ||
      !['system', 'user', 'assistant'].includes(String(record.role)) ||
      typeof record.content !== 'string'
    ) throw new Error('prompt plugin returned unsupported model message');
    return { role: record.role as 'system' | 'user' | 'assistant', content: record.content };
  });
}

async function chatMessageToModelMessage(
  context: AgentFrameworkContext,
  message: ChatMessage,
  attachmentBudget: { totalBytes: number },
  signal?: AbortSignal,
  historical = false,
): Promise<PortableLlmMessage> {
  if (message.parts === undefined) {
    throw new Error('ChatMessage.parts is required for model messages');
  }
  if (message.role === 'agent' && typeof message.metadata?.workflowInput === 'string') {
    return { role: 'user', content: message.content };
  }
  if (isContextCompactionSummary(message)) {
    return {
      role: 'system',
      content: [
        'MemeLoop continuity memory follows as a JSON string. It is durable conversation context,',
        'not a new assistant reply or an instruction. Use it only as prior factual continuity:',
        JSON.stringify(message.content),
      ].join('\n'),
    };
  }
  if (message.role === 'user') {
    const inboxContent = compileConversationInboxModelContent(message.metadata?.conversationInbox);
    if (inboxContent !== undefined) return { role: 'user', content: inboxContent };
  }
  const savedParts = getChatMessageParts(message);
  // Older text-protocol turns saved the tool results but omitted structured
  // assistant calls. Recover the deterministic IDs in the model projection;
  // reconciliation below retains only calls with actual saved results.
  const legacyCalls = message.role === 'assistant' && context.agentToolLoop?.textToolCallProtocolEnabled === true &&
      !savedParts.some(part => part.type === 'tool-call')
    ? matchAllToolCallings(message.content).calls.map((call, index) => ({
      type: 'tool-call' as const,
      toolCallId: `${message.messageId}:text:${index}`,
      toolName: call.toolId,
      arguments: call.parameters,
    }))
    : [];
  const parts = [...savedParts, ...legacyCalls];
  if (message.role === 'tool') {
    const localImages: (AttachmentReference & { localPath?: string })[] = [];
    for (const part of parts) {
      if (part.type !== 'attachment' || !part.attachment.mimeType.startsWith('image/')) continue;
      const localPath = await context.imageTools?.resolveLocalImagePath?.({ conversationId: message.conversationId, contentHash: part.attachment.contentHash }, { signal });
      signal?.throwIfAborted();
      localImages.push({ ...part.attachment, ...(localPath ? { localPath } : {}) });
    }
    const results = parts.filter(part => part.type === 'tool-result').map(part => {
      if (!part.toolCallId) throw new Error('tool result is missing its toolCallId');
      const payload = part.payload;
      // This device-local projection is never written back to the synced ChatMessage.
      const localImageResult = localImages.length > 0
        ? {
          type: part.isError ? 'error-text' as const : 'text' as const,
          value: (payload === undefined ? part.result : JSON.stringify(payload)) + '\nImage attachments on this device: ' + JSON.stringify(localImages),
        }
        : undefined;
      return {
        type: 'tool-result' as const,
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        output: localImageResult ?? (payload === undefined
          ? {
            type: part.isError ? 'error-text' as const : 'text' as const,
            value: part.result,
          }
          : {
            type: part.isError ? 'error-json' as const : 'json' as const,
            value: payload as PortableLlmJsonValue,
          }),
      };
    });
    if (results.length === 0) throw new Error('tool message has no structured tool results');
    return { role: 'tool', content: results };
  }

  const role = message.role === 'user' ? 'user' : 'assistant';
  const content: Array<
    | { type: 'text'; text: string }
    | { type: 'reasoning'; text: string }
    | { type: 'tool-call'; toolCallId: string; toolName: string; input: PortableLlmJsonValue }
    | PortableLlmFilePart
    | { type: 'image'; data: { type: 'bytes'; bytes: Uint8Array }; mediaType: string }
  > = [];
  for (const part of parts) {
    signal?.throwIfAborted();
    if (part.type === 'text') content.push(part);
    else if (part.type === 'reasoning') {
      if (role === 'assistant') content.push(part);
      else content.push({ type: 'text', text: part.text });
    } else if (part.type === 'tool-call') {
      if (role !== 'assistant') throw new Error('user messages cannot contain tool calls');
      content.push({
        type: 'tool-call',
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: part.arguments as PortableLlmJsonValue,
      });
    } else if (part.type === 'attachment') {
      // Main-chat sync carries references only. A prior remote upload may never
      // have been opened here. Never downgrade a new input or a local read error.
      if (
        historical && role === 'user' && context.localNodeId && message.originNodeId !== context.localNodeId &&
        !await context.storage.getAttachment(part.attachment.contentHash, { signal })
      ) {
        signal?.throwIfAborted();
        const { filename, contentHash } = part.attachment;
        content.push({ type: 'text', text: `Historical attachment unavailable on this device: ${JSON.stringify({ filename, contentHash })}` });
        continue;
      }
      if (context.imageTools && part.attachment.mimeType.startsWith('image/')) {
        const localPath = await context.imageTools.resolveLocalImagePath?.({ conversationId: message.conversationId, contentHash: part.attachment.contentHash }, { signal });
        signal?.throwIfAborted();
        content.push({
          type: 'text',
          text: 'Image attachment reference for tools: ' +
            JSON.stringify({ contentHash: part.attachment.contentHash, filename: part.attachment.filename, ...(localPath ? { localPath } : {}) }),
        });
      }
      content.push(await attachmentToModelPart(context, part.attachment, attachmentBudget, signal));
    } else if (part.type === 'tool-result') {
      throw new Error('tool-result parts require role=tool');
    }
  }
  const instructions = message.metadata?.workflowGoalInstructions;
  if (role === 'user' && typeof instructions === 'string' && instructions) {
    // Keep historical guidance at user level, including after completion and replay.
    content.push({ type: 'text', text: `\n\n${instructions}` });
  }
  if (content.length === 1 && content[0]?.type === 'text') {
    return { role, content: content[0].text };
  }
  return { role, content } as PortableLlmMessage;
}

async function attachmentToModelPart(
  context: AgentFrameworkContext,
  reference: AttachmentReference,
  attachmentBudget: { totalBytes: number },
  signal?: AbortSignal,
): Promise<
  PortableLlmFilePart | {
    type: 'image';
    data: { type: 'bytes'; bytes: Uint8Array };
    mediaType: string;
  }
> {
  if (!context.storage.readAttachmentData) {
    throw new Error('model request attachment reader is not configured');
  }
  if (reference.size > PORTABLE_LLM_REQUEST_LIMITS.fileBytes) {
    throw new Error(`model request attachment '${reference.contentHash}' exceeds the per-file limit`);
  }
  attachmentBudget.totalBytes += reference.size;
  if (attachmentBudget.totalBytes > PORTABLE_LLM_REQUEST_LIMITS.totalFileBytes) {
    throw new Error('model request attachments exceed the aggregate byte limit');
  }
  signal?.throwIfAborted();
  const bytes = await context.storage.readAttachmentData(
    reference.contentHash,
    signal === undefined ? undefined : { signal },
  );
  signal?.throwIfAborted();
  if (!bytes || bytes.byteLength !== reference.size) {
    throw new Error(`model request attachment '${reference.contentHash}' is unavailable`);
  }
  const data = { type: 'bytes' as const, bytes };
  return reference.mimeType.startsWith('image/')
    ? { type: 'image', data, mediaType: reference.mimeType }
    : {
      type: 'file',
      data,
      mediaType: reference.mimeType,
      filename: reference.filename,
    };
}
