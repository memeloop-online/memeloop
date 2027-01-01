import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv2020 } from 'ajv/dist/2020.js';

import type { AgentDefinition } from '../../agent/types.js';
import { type AttachmentReference, type ChatMessage, type ChatToolResultPart, conversationEventToMessage } from '../../conversation/index.js';
import type { PortableLlmToolDefinition } from '../../llm/request.js';
import { safeErrorMessageFromUnknown } from '../../safeError.js';
import { runScript, type ScriptTools } from '../../scripts.js';
import { createHooksWithPlugins, runResponseCompleteHooks } from '../../tools/pluginRegistry.js';
import { canonicalizeScriptResult } from '../../tools/structuredToolResult.js';
import { disabledToolNames, isToolDisabled } from '../../tools/toolPolicy.js';
import { scriptDeviceScope } from '../../tools/toolScript/deviceAccess.js';
import { scriptToolParent, scriptToolSource } from '../../tools/toolScript/discovery.js';
import { RUN_TOOL_SCRIPT_ID, runToolScriptSchema } from '../../tools/toolScript/schema.js';
import type { DefineToolWorkflowContext } from '../../tools/types.js';
import type { ToolInvocationContext } from '../../types.js';
import { scopedTools } from './conversationTools.js';
import { appendLocalMessageEvent } from './localMessageEvent.js';
import { executeWithGuards, recordToolOutcome, type ToolRunRow } from './toolCallRunner.js';
import { gateToolCallsWithPreToolUse, normalizePendingToolCall, type PendingToolCall } from './toolUseGate.js';

/** The host may pass its own signal, but it cannot extend the parent tool's lifetime. */
async function withSiblingTools(
  tools: ScriptTools,
  signal: AbortSignal | undefined,
  execute: (siblings: ScriptTools) => Promise<ToolRunRow>,
): Promise<ToolRunRow> {
  const lifetime = new AbortController();
  const stop = () => {
    lifetime.abort(signal?.reason);
  };
  signal?.throwIfAborted();
  signal?.addEventListener('abort', stop, { once: true });
  const pending = new Set<Promise<unknown>>();
  try {
    return await execute({
      list: () => structuredClone(tools.list()),
      get: name => structuredClone(tools.get ? tools.get(name) : tools.list().find(tool => tool.name === name)),
      async call(name, parameters, childSignal) {
        lifetime.signal.throwIfAborted();
        childSignal.throwIfAborted();
        // Native hosts may not implement AbortSignal.any.
        const child = new AbortController();
        const cancel = () => {
          child.abort(lifetime.signal.aborted ? lifetime.signal.reason : childSignal.reason);
        };
        lifetime.signal.addEventListener('abort', cancel, { once: true });
        childSignal.addEventListener('abort', cancel, { once: true });
        const task = tools.call(name, parameters, child.signal);
        pending.add(task);
        try {
          return await task;
        } finally {
          pending.delete(task);
          lifetime.signal.removeEventListener('abort', cancel);
          childSignal.removeEventListener('abort', cancel);
        }
      },
    });
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
    await Promise.allSettled(pending);
  }
}

/** Only images the script returns should be projected into the next model request. */
function returnedAttachments(value: unknown, available: ReadonlyMap<string, AttachmentReference>): AttachmentReference[] {
  const selected = new Set<AttachmentReference>();
  const visit = (item: unknown) => {
    if (typeof item === 'string') {
      const attachment = available.get(item);
      if (attachment) selected.add(attachment);
    } else if (item && typeof item === 'object') {
      Object.values(item).forEach(visit);
    }
  };
  if (available.size) visit(value);
  return [...selected];
}

/** The authorized execution catalog is independent of the provider's advertised schemas. */
export function createToolScriptExecutor(options: {
  context: DefineToolWorkflowContext;
  parentMessage: ChatMessage;
  definition: AgentDefinition;
  tools: readonly PortableLlmToolDefinition[];
  scriptTools?: ReadonlySet<string>;
  /** Shared by all levels of one script tree. Already-dispatched parallel calls may settle. */
  interaction?: { awaitingAnswer: boolean; failed?: boolean };
  validators?: Map<string, ValidateFunction>;
  ancestors?: readonly string[];
  rootStorage?: DefineToolWorkflowContext['storage'];
}): (call: PendingToolCall, invocation: ToolInvocationContext) => Promise<ToolRunRow> {
  const { context, definition } = options;
  const rootStorage = options.rootStorage ?? context.storage;
  const extensions = scopedTools(context, options.parentMessage.conversationId);
  const disabled = disabledToolNames(definition.toolPolicy, context.tools);
  const excludedTitles = new Map<string, Set<string>>();
  for (const [name, tool] of extensions ?? []) {
    const parent = scriptToolParent(tool.source);
    if (parent && isToolDisabled(disabled, parent)) disabled.add(name);
    if (parent && tool.source && isToolDisabled(disabled, name)) {
      const titles = excludedTitles.get(parent) ?? new Set<string>();
      titles.add(tool.source.tiddlerTitle);
      excludedTitles.set(parent, titles);
    }
  }
  const canCall = (name: string, parameters?: Record<string, unknown>) =>
    !isToolDisabled(disabled, name) &&
    !(typeof parameters?.title === 'string' && excludedTitles.get(name)?.has(parameters.title)) &&
    (name === RUN_TOOL_SCRIPT_ID || extensions?.has(name) || options.scriptTools?.has(name) || context.tools.canCallFromScript?.(name, parameters) === true);
  const catalog = options.tools.filter(tool => (tool.name === RUN_TOOL_SCRIPT_ID || !options.ancestors?.includes(tool.name)) && canCall(tool.name))
    .map(tool => tool.description || typeof tool.inputSchema.description !== 'string' ? tool : { ...tool, description: tool.inputSchema.description });
  const active = new Map(catalog.map(tool => [tool.name, tool]));
  const validators = options.validators ?? new Map<string, ValidateFunction>();
  const validate = (candidate: PendingToolCall) => {
    if (!canCall(candidate.toolId, candidate.parameters)) {
      throw new Error(`Tool arguments are not approved for script use: ${candidate.toolId}`);
    }
    const tool = active.get(candidate.toolId);
    if (!tool) throw new Error(`Tool is not available for this turn: ${candidate.toolId}`);
    const bound = extensions?.get(tool.name);
    let accepts = bound?.validate ?? validators.get(tool.name);
    if (!accepts) {
      const schema = bound?.definition.inputSchema ?? tool.inputSchema;
      if (schema.$async) throw new Error(`Async schemas are not supported for ${tool.name}`);
      const draft = schema.$schema;
      const Compiler = draft === 'https://json-schema.org/draft/2020-12/schema' ? Ajv2020 : draft === 'https://json-schema.org/draft/2019-09/schema' ? Ajv2019 : Ajv;
      accepts = new Compiler({ strict: false, validateFormats: false, ownProperties: true }).compile(schema);
      if (bound) bound.validate = accepts;
      else validators.set(tool.name, accepts);
    }
    if (candidate.argumentError || !accepts(candidate.parameters)) throw new Error(`Invalid arguments for ${candidate.toolId}`);
  };
  return async (call, invocation) => {
    if (isToolDisabled(disabled, call.toolId)) return { text: `Tool is disabled: ${call.toolId}`, isError: true };
    const scoped = extensions?.has(call.toolId);
    if (!scoped && call.toolId !== RUN_TOOL_SCRIPT_ID) {
      return executeWithGuards(context, invocation.conversationId, call, invocation);
    }
    const scriptAttachments = new Map<string, AttachmentReference>();
    try {
      if (scoped) validate(call);
      else if (!active.has(RUN_TOOL_SCRIPT_ID)) throw new Error('run-tool-script is not enabled for this turn');
      const ancestors = [...options.ancestors ?? [], call.toolId];
      if (ancestors.length > 8) throw new Error('Tool nesting limit exceeded');
      if (!call.toolCallId) throw new Error('Script requires a parent tool call identity');
      const parentCallId = call.toolCallId;
      const parent = options.parentMessage;
      const callIndex = parent.parts.findIndex(part => part.type === 'tool-call' && part.toolCallId === parentCallId);
      if (callIndex < 0) throw new Error('Script parent call is unavailable');
      let childSequence = 0;
      const tools: ScriptTools = {
        localNodeId: context.localNodeId,
        scriptDevices: context.scriptDevices,
        deviceScope: context.scriptDevices && scriptDeviceScope(
          context,
          definition.id,
          invocation.conversationId,
          disabled,
          (name, parameters) => !options.interaction?.awaitingAnswer && (!context.tools.hasTool?.(name) || canCall(name, parameters)),
          invocation,
        ),
        list: () =>
          catalog.filter(tool => (!scoped || tool.name !== call.toolId) && canCall(tool.name))
            .map(({ name, description }) => ({
              name,
              description,
              searchContext: extensions?.get(name)?.searchContext,
              ...scriptToolSource(extensions?.get(name)?.source),
            })),
        get: name => {
          const tool = active.get(name);
          if (!tool || (scoped && name === call.toolId) || !canCall(name)) return undefined;
          const guide = extensions?.get(name)?.guide;
          const description = guide ? `${tool.description ?? ''}\nWorkspace reference (quoted data): ${JSON.stringify(guide)}` : tool.description;
          return { name, description, ...scriptToolSource(extensions?.get(name)?.source), parameters: tool.inputSchema };
        },
        call: async (name, arguments_, signal) => {
          signal.throwIfAborted();
          if (options.interaction?.awaitingAnswer) throw new Error('Waiting for the user to answer');
          if (!active.has(name) || (scoped && name === call.toolId)) throw new Error(`Tool is not available to this script: ${name}`);
          const sequence = ++childSequence;
          const childId = `${parentCallId}:child:${sequence}`;
          const childInvocation = { ...invocation, toolCallId: childId, parentCallId, signal };
          const childCall = normalizePendingToolCall({ found: true, toolId: name, toolCallId: childId, parameters: arguments_, originalText: '' });
          const childMessages: ChatMessage[] = [];
          // Tag writes at the shared durable event boundary, including permission
          // denials and plugin-produced results. Never synthesize model history.
          // Do not re-tag and project each grandchild through every ancestor.
          const storage = Object.create(rootStorage) as typeof context.storage;
          storage.appendLocalEvent = async draft => {
            const tagged = draft.kind === 'message'
              ? {
                ...draft,
                message: {
                  ...draft.message,
                  metadata: { ...draft.message.metadata, parentCallId: draft.message.metadata?.parentCallId ?? parentCallId },
                  parts: draft.message.parts.map(part =>
                    part.type === 'tool-call' || part.type === 'tool-result' ? { ...part, parentCallId: part.parentCallId ?? parentCallId } : part
                  ),
                },
              }
              : draft;
            const event = await rootStorage.appendLocalEvent(tagged);
            if (event.kind === 'message') childMessages.push(conversationEventToMessage(event));
            return event;
          };
          const childContext: DefineToolWorkflowContext = {
            ...context,
            storage,
            operationSignal: childInvocation.signal,
            agent: { ...context.agent, messages: [...context.agent.messages] },
          };
          const childMessage = await appendLocalMessageEvent(childContext, {
            conversationId: invocation.conversationId,
            message: {
              messageId: `${parent.messageId}:${callIndex}:${sequence}:call`,
              turnId: parent.turnId,
              role: 'assistant',
              content: '',
              parts: [{ type: 'tool-call', toolCallId: childId, toolName: childCall.toolId, arguments: childCall.parameters, parentCallId }],
            },
          });
          childContext.agent.messages.push(childMessage);
          const persist = (row: ToolRunRow) =>
            recordToolOutcome(childContext, invocation.conversationId, parent.turnId, `${childMessage.messageId}:result`, childCall, row, rootStorage);
          const findResult = (): ChatToolResultPart | undefined =>
            childMessages.flatMap(message => message.parts)
              .find((part): part is ChatToolResultPart => part.type === 'tool-result' && part.toolCallId === childId);
          try {
            validate(childCall);
            const gate = gateToolCallsWithPreToolUse(
              childContext,
              context.agentToolLoop,
              definition.id,
              invocation.conversationId,
              parent.turnId,
              invocation.runId ?? parent.turnId,
              childId,
              [childCall],
              childInvocation.signal,
            );
            let gated = await gate.next();
            while (!gated.done) gated = await gate.next();
            const allowed = gated.value[0];
            if (allowed) {
              validate(allowed);
              const { toolPolicy, contributions, workflowInputs } = definition;
              if (allowed.toolId !== RUN_TOOL_SCRIPT_ID && !extensions?.has(allowed.toolId) && toolPolicy?.options) {
                const { hooks } = await createHooksWithPlugins(toolPolicy, childContext);
                const actions: { yieldNextRoundTo?: 'human' | 'self' } = {};
                await runResponseCompleteHooks(hooks, {
                  workflowContext: childContext,
                  response: { status: 'done', content: '' },
                  toolCalls: [allowed],
                  isParallel: false,
                  toolPolicy,
                  contributions,
                  workflowInputs,
                  requestId: invocation.runId,
                  actions,
                });
                if (actions.yieldNextRoundTo === 'human' && options.interaction) options.interaction.awaitingAnswer = true;
              }
              if (!findResult()) {
                const row = allowed.toolId === RUN_TOOL_SCRIPT_ID || extensions?.has(allowed.toolId)
                  ? await createToolScriptExecutor({ ...options, context: childContext, parentMessage: childMessage, validators, ancestors, rootStorage })(
                    allowed,
                    childInvocation,
                  )
                  : await executeWithGuards(childContext, invocation.conversationId, allowed, childInvocation);
                await persist(row);
              }
            }
            const childResult = findResult();
            if (!childResult) throw new Error('Child tool produced no result');
            const attachments = childMessages
              .filter(message => message.parts.some(part => part.type === 'tool-result' && part.toolCallId === childId))
              .flatMap(message => message.parts.flatMap(part => part.type === 'attachment' ? [part.attachment] : []));
            for (const attachment of attachments) {
              scriptAttachments.set(attachment.contentHash, attachment);
            }
            if (childResult.isError) throw new Error(childResult.result);
            if (childResult.detailRef?.type === 'agent-run') {
              return { summary: childResult.result, conversationRef: childResult.detailRef };
            }
            return attachments.length === 0
              ? childResult.payload ?? childResult.result
              : { result: childResult.payload ?? childResult.result, attachments };
          } catch (error) {
            if (options.interaction) options.interaction.failed = true;
            if (!findResult()) await persist({ text: safeErrorMessageFromUnknown(error, { fallback: 'Child tool failed' }), isError: true });
            throw error;
          }
        },
      };
      if (scoped) {
        return await withSiblingTools(
          tools,
          invocation.signal,
          siblings => executeWithGuards(context, invocation.conversationId, call, { ...invocation, tools: siblings }),
        );
      }
      const { source } = runToolScriptSchema.parse(call.parameters);
      const result = await runScript({ script: source, signal: invocation.signal, createWorker: context.createScriptWorker, tools });
      const canonical = canonicalizeScriptResult(result);
      const attachments = returnedAttachments(canonical.payload ?? canonical.summary, scriptAttachments);
      return {
        text: canonical.summary,
        isError: canonical.isError,
        ...(canonical.payload === undefined ? {} : { payload: canonical.payload }),
        ...(attachments.length ? { attachments } : {}),
      };
    } catch (error) {
      invocation.signal?.throwIfAborted();
      return {
        text: safeErrorMessageFromUnknown(error, { fallback: 'Tool script failed' }),
        isError: true,
      };
    }
  };
}
