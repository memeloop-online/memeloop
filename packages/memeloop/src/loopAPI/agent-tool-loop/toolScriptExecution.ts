import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv2020 } from 'ajv/dist/2020.js';

import type { AgentDefinition } from '../../agent/types.js';
import { type AttachmentReference, type ChatMessage, type ChatToolResultPart, conversationEventToMessage } from '../../conversation/index.js';
import type { PortableLlmToolDefinition } from '../../llm/request.js';
import { safeErrorMessageFromUnknown } from '../../safeError.js';
import { createHooksWithPlugins, resolvePromptPluginMap, runResponseCompleteHooks } from '../../tools/pluginRegistry.js';
import { canonicalizeToolResult } from '../../tools/structuredToolResult.js';
import { evaluateToolScript } from '../../tools/toolScript/evaluateToolScript.js';
import { RUN_TOOL_SCRIPT_ID, runToolScriptSchema } from '../../tools/toolScript/schema.js';
import type { DefineToolAgentFrameworkContext, FrameworkPluginToolConfig } from '../../tools/types.js';
import type { ToolInvocationContext } from '../../types.js';
import { appendLocalMessageEvent } from './localMessageEvent.js';
import { executeWithGuards, type ToolRunRow } from './toolCallRunner.js';
import { gateToolCallsWithPreToolUse, normalizePendingToolCall, type PendingToolCall } from './toolUseGate.js';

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

/** A turn-scoped executor: the model's advertised tools are the capability boundary. */
export function createToolScriptExecutor(options: {
  context: DefineToolAgentFrameworkContext;
  parentMessage: ChatMessage;
  definition: AgentDefinition;
  tools: readonly PortableLlmToolDefinition[];
  recentToolCalls: string[];
  depth?: number;
  callBudget?: { remaining: number };
  validators?: Map<string, ValidateFunction>;
}): (call: PendingToolCall, invocation: ToolInvocationContext) => Promise<ToolRunRow> {
  const { context, definition, recentToolCalls } = options;
  const depth = options.depth ?? 0;
  const callBudget = options.callBudget ?? { remaining: 128 };
  const catalog = options.tools.filter(tool => tool.name === RUN_TOOL_SCRIPT_ID || context.tools.canCallFromScript?.(tool.name) === true);
  const active = new Map(catalog.map(tool => [tool.name, tool]));
  const validators = options.validators ?? new Map<string, ValidateFunction>();
  return async (call, invocation) => {
    if (call.toolId !== RUN_TOOL_SCRIPT_ID) {
      return executeWithGuards(context, invocation.conversationId, recentToolCalls, call, invocation);
    }
    const scriptAttachments = new Map<string, AttachmentReference>();
    try {
      if (depth >= 4) throw new Error('Tool script exceeded maximum nesting depth');
      if (!options.tools.some(tool => tool.name === RUN_TOOL_SCRIPT_ID)) throw new Error('runToolScript is not enabled for this turn');
      const { source } = runToolScriptSchema.parse(call.parameters);
      if (!call.toolCallId) throw new Error('Script requires a parent tool call identity');
      const parentCallId = call.toolCallId;
      const parent = options.parentMessage;
      const callIndex = parent.parts.findIndex(part => part.type === 'tool-call' && part.toolCallId === parentCallId);
      if (callIndex < 0) throw new Error('Script parent call is unavailable');
      let childSequence = 0;
      const result = await evaluateToolScript(source, {
        list: () => catalog.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.inputSchema })),
        call: async (name: string, arguments_: Record<string, unknown>, signal?: AbortSignal) => {
          const childInvocation = { ...invocation, signal: signal ?? invocation.signal };
          childInvocation.signal?.throwIfAborted();
          if (--callBudget.remaining < 0) throw new Error('Tool script exceeded 128 child calls');
          const sequence = ++childSequence;
          const childId = `${parentCallId}:child:${sequence}`;
          const childCall = normalizePendingToolCall({ found: true, toolId: name, toolCallId: childId, parameters: arguments_, originalText: '' });
          const childMessages: ChatMessage[] = [];
          // Tag writes at the shared durable event boundary, including permission
          // denials and plugin-produced results. Never synthesize model history.
          const storage = Object.create(context.storage) as typeof context.storage;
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
            const event = await context.storage.appendLocalEvent(tagged);
            if (event.kind === 'message') childMessages.push(conversationEventToMessage(event));
            return event;
          };
          const childContext: DefineToolAgentFrameworkContext = {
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
          const persist = async (row: ToolRunRow) => {
            await appendLocalMessageEvent(childContext, {
              conversationId: invocation.conversationId,
              message: {
                messageId: `${childMessage.messageId}:result`,
                turnId: parent.turnId,
                role: 'tool',
                content: row.text,
                metadata: { isToolResult: true, isError: row.isError, toolId: childCall.toolId, toolParameters: childCall.parameters },
                ...(row.detailRef === undefined ? {} : { detailRef: row.detailRef }),
                parts: [{
                  type: 'tool-result',
                  toolCallId: childId,
                  toolName: childCall.toolId,
                  parameters: childCall.parameters,
                  result: row.text,
                  isError: row.isError,
                  ...(row.payload === undefined ? {} : { payload: row.payload }),
                  ...(row.detailRef === undefined ? {} : { detailRef: row.detailRef }),
                  parentCallId,
                }, ...(row.attachments ?? []).map(attachment => ({ type: 'attachment' as const, attachment }))],
              },
            });
          };
          const findResult = (): ChatToolResultPart | undefined =>
            childMessages.flatMap(message => message.parts)
              .find((part): part is ChatToolResultPart => part.type === 'tool-result' && part.toolCallId === childId);
          const validate = (candidate: PendingToolCall) => {
            if (candidate.toolId !== RUN_TOOL_SCRIPT_ID && context.tools.canCallFromScript?.(candidate.toolId, candidate.parameters) !== true) {
              throw new Error(`Tool arguments are not approved for script use: ${candidate.toolId}`);
            }
            const tool = active.get(candidate.toolId);
            if (!tool) throw new Error(`Tool is not available to this script: ${candidate.toolId}`);
            let accepts = validators.get(tool.name);
            if (!accepts) {
              const draft = tool.inputSchema.$schema;
              const Compiler = draft === 'https://json-schema.org/draft/2020-12/schema' ? Ajv2020 : draft === 'https://json-schema.org/draft/2019-09/schema' ? Ajv2019 : Ajv;
              accepts = new Compiler({ strict: false, validateFormats: false }).compile(tool.inputSchema);
              validators.set(tool.name, accepts);
            }
            if (candidate.argumentError || !accepts(candidate.parameters)) throw new Error(`Invalid arguments for ${candidate.toolId}`);
          };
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
              const framework = definition.agentFrameworkConfig as { plugins?: FrameworkPluginToolConfig[] } | undefined;
              if (allowed.toolId !== RUN_TOOL_SCRIPT_ID && framework?.plugins?.length) {
                const { hooks } = await createHooksWithPlugins(framework, { pluginRegistry: resolvePromptPluginMap(childContext) });
                await runResponseCompleteHooks(hooks, {
                  agentFrameworkContext: childContext,
                  response: { status: 'done', content: '' },
                  toolCalls: [allowed],
                  isParallel: false,
                  agentFrameworkConfig: framework,
                  requestId: invocation.runId,
                  toolConfig: { id: '_memeloop', toolId: '_memeloop' },
                  actions: {},
                });
              }
              if (!findResult()) {
                const row = allowed.toolId === RUN_TOOL_SCRIPT_ID
                  ? await createToolScriptExecutor({ ...options, context: childContext, parentMessage: childMessage, depth: depth + 1, callBudget, validators })(
                    allowed,
                    childInvocation,
                  )
                  : await executeWithGuards(childContext, invocation.conversationId, recentToolCalls, allowed, childInvocation);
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
            return attachments.length === 0
              ? childResult.payload ?? childResult.result
              : { result: childResult.payload ?? childResult.result, attachments };
          } catch (error) {
            if (!findResult()) await persist({ text: safeErrorMessageFromUnknown(error, { fallback: 'Child tool failed' }), isError: true });
            throw error;
          }
        },
      }, invocation.signal);
      const canonical = canonicalizeToolResult({ result });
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
