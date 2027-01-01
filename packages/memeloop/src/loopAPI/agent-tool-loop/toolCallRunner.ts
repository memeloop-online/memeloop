import { type AttachmentReference, type DetailReference } from '../../conversation/index.js';
import { TOOL_PARAMETER_PARSE_ERROR_KEY } from '../../promptUtilities/responsePatternUtility.js';
import { safeErrorMessageFromUnknown } from '../../safeError.js';
import { SUBMIT_ARTIFACT } from '../../tools/builtins/submitArtifact.js';
import { canonicalizeToolResult, truncateToolSummary } from '../../tools/structuredToolResult.js';
import type { ToolInvocationContext, WorkflowContext } from '../../types.js';
import type { AgentLoopStep } from '../types.js';
import { scopedTools } from './conversationTools.js';
import { appendLocalMessageEvent } from './localMessageEvent.js';
import type { PendingToolCall } from './toolUseGate.js';

export type ToolRunRow = {
  text: string;
  isError: boolean;
  payload?: unknown;
  attachments?: AttachmentReference[];
  detailRef?: DetailReference;
  awaitSessionId?: string;
};

type CompletedToolCall = ToolRunRow & { call: PendingToolCall; callIndex: number };

/** Only a user stop/interrupt may finish recording an already-started batch.
 * Lease loss and shutdown must still fence all subsequent writes. */
export class AgentRunInterrupted extends Error {
  constructor() {
    super('Agent run interrupted');
    this.name = 'AbortError';
  }
}

function assertBatchWritable(signal?: AbortSignal): void {
  if (signal?.aborted && !(signal.reason instanceof AgentRunInterrupted)) signal.throwIfAborted();
}

async function executeRegistryTool(
  context: WorkflowContext,
  toolId: string,
  parameters: Record<string, unknown>,
  invocation: ToolInvocationContext,
): Promise<ToolRunRow> {
  invocation.signal?.throwIfAborted();
  const bound = scopedTools(context, invocation.conversationId)?.get(toolId);
  if (bound?.hostRoute && bound.hostRoute.runId !== invocation.runId) {
    return { text: 'Conversation tool run mismatch.', isError: true };
  }
  const impl = (bound?.execute ?? context.tools.getTool(toolId)) as
    | ((arguments_: Record<string, unknown>, invocation?: ToolInvocationContext) => unknown)
    | undefined;

  if (typeof impl !== 'function') {
    return {
      text: `No tool registered for "${toolId}".`,
      isError: true,
    };
  }

  try {
    // A dispatched tool can still commit a write after abort. Drain it before
    // admitting a replacement turn; do not race its result against the signal.
    const raw = await impl(parameters, invocation);
    assertBatchWritable(invocation.signal);
    return canonicalToolRunRow(raw);
  } catch (error) {
    if (invocation.signal?.aborted) invocation.signal.throwIfAborted();
    const message = safeErrorMessageFromUnknown(error, { fallback: 'Tool execution failed' });
    if (context.logger?.warn) {
      context.logger.warn('[agentToolLoop] tool execution error', toolId, message);
    } else {
      console.warn('[agentToolLoop] tool execution error', toolId, message);
    }
    return { text: message, isError: true };
  }
}

function canonicalToolRunRow(raw: unknown): ToolRunRow {
  const canonical = canonicalizeToolResult(raw);
  return {
    text: canonical.summary,
    ...(canonical.attachments === undefined ? {} : { attachments: canonical.attachments }),
    isError: canonical.isError,
    ...(canonical.payload === undefined ? {} : { payload: canonical.payload }),
    ...(canonical.detailRef === undefined ? {} : { detailRef: canonical.detailRef }),
    ...(canonical.awaitSessionId === undefined ? {} : { awaitSessionId: canonical.awaitSessionId }),
  };
}

export async function executeWithGuards(
  context: WorkflowContext,
  conversationId: string,
  call: PendingToolCall,
  invocation: ToolInvocationContext,
): Promise<ToolRunRow> {
  invocation.signal?.throwIfAborted();
  const parameterParseError = call.parameters[TOOL_PARAMETER_PARSE_ERROR_KEY];
  if (typeof parameterParseError === 'string') {
    return { text: parameterParseError, isError: true };
  }

  const row = await executeRegistryTool(context, call.toolId, call.parameters, invocation);

  if (!invocation.signal?.aborted && context.hooks?.hasHooks('PostToolUse')) {
    await context.hooks.executeHooks(
      'PostToolUse',
      { ...context, operationSignal: invocation.signal },
      {
        toolId: call.toolId,
        parameters: call.parameters,
        result: row.text,
        isError: row.isError,
        conversationId,
      },
    );
  }

  return row;
}

export async function persistToolResult(
  context: WorkflowContext,
  conversationId: string,
  turnId: string,
  messageIdentity: string,
  callIndex: number,
  call: PendingToolCall,
  row: ToolRunRow,
): Promise<void> {
  const messageId = `${conversationId}:t:${messageIdentity}:${callIndex}:${call.toolId}`;
  await recordToolOutcome(context, conversationId, turnId, messageId, call, row);
}

/** Use one publication boundary for direct calls and arbitrarily nested scripts. */
export async function recordToolOutcome(
  context: WorkflowContext,
  conversationId: string,
  turnId: string,
  messageId: string,
  call: PendingToolCall,
  row: ToolRunRow,
  publicationStorage = context.storage,
): Promise<void> {
  if (call.toolId === SUBMIT_ARTIFACT && !row.isError && row.attachments?.length === 1) {
    const attachment = row.attachments[0];
    const caption = typeof call.parameters.caption === 'string' ? call.parameters.caption.trim() : '';
    const id = `artifact:${messageId}`;
    const existing = await publicationStorage.getMessageById?.(conversationId, id);
    if (!existing) {
      await appendLocalMessageEvent({ ...context, storage: publicationStorage }, {
        conversationId,
        message: {
          messageId: id,
          turnId,
          role: 'assistant',
          content: caption,
          parts: [...(caption ? [{ type: 'text' as const, text: caption }] : []), { type: 'attachment', attachment }],
        },
      });
    } else if (!existing.parts.some(part => part.type === 'attachment' && part.attachment.contentHash === attachment.contentHash)) {
      throw new Error('Conflicting artifact for an existing tool call.');
    }
  }
  await appendLocalMessageEvent(context, {
    conversationId,
    message: {
      messageId,
      turnId,
      role: 'tool',
      content: row.text,
      parts: [
        {
          type: 'tool-result',
          ...(call.toolCallId ? { toolCallId: call.toolCallId } : {}),
          toolName: call.toolId,
          parameters: call.parameters,
          result: row.text,
          isError: row.isError,
          ...(row.payload === undefined ? {} : { payload: row.payload }),
          ...(row.detailRef === undefined ? {} : { detailRef: row.detailRef }),
        },
        ...(row.attachments ?? []).map(attachment => ({ type: 'attachment' as const, attachment })),
      ],
      ...(row.detailRef === undefined ? {} : { detailRef: row.detailRef }),
      metadata: {
        isToolResult: true,
        isError: row.isError,
        toolId: call.toolId,
        toolParameters: call.parameters,
      },
    },
  });
}

async function persistTerminalAwaitCompletion(
  context: WorkflowContext,
  options: WorkflowContext['agentToolLoop'],
  conversationId: string,
  turnId: string,
  messageIdentity: string,
  callIndex: number,
  call: PendingToolCall,
  row: ToolRunRow,
  signal?: AbortSignal,
): Promise<void> {
  const sid = row.awaitSessionId;
  const wait = options?.waitForTerminalSession;
  if (!sid || !wait || row.isError) return;
  const done = await waitForAbortable(wait(sid), signal);
  signal?.throwIfAborted();
  const body = truncateToolSummary(
    `[terminal.await done] session=${sid}\nexitCode: ${done.exitCode ?? 'null'}\n---\n${done.truncatedOutput}`,
  );
  const resolvedExitCode = done.exitCode ?? row.detailRef?.exitCode;
  const detailReference = row.detailRef
    ? {
      ...row.detailRef,
      ...(resolvedExitCode === undefined ? {} : { exitCode: resolvedExitCode }),
    }
    : undefined;
  const messageId = `${conversationId}:t:${messageIdentity}:${callIndex}:${call.toolId}:await`;
  await appendLocalMessageEvent(context, {
    conversationId,
    message: {
      messageId,
      turnId,
      role: 'tool',
      content: body,
      parts: [
        {
          type: 'tool-result',
          ...(call.toolCallId ? { toolCallId: call.toolCallId } : {}),
          toolName: call.toolId,
          parameters: call.parameters,
          result: body,
          ...(detailReference ? { detailRef: detailReference } : {}),
        },
      ],
      ...(detailReference ? { detailRef: detailReference } : {}),
      metadata: {
        isToolResult: true,
        toolId: call.toolId,
        toolParameters: call.parameters,
        awaitSessionId: sid,
      },
    },
  });
}

function toolStep(row: CompletedToolCall, parallel: boolean): AgentLoopStep {
  return {
    type: 'tool',
    data: {
      toolId: row.call.toolId,
      parameters: row.call.parameters,
      parallel,
      result: row.text,
      isError: row.isError,
    },
  };
}

export async function* runRegistryToolCalls(options: {
  context: WorkflowContext;
  agentToolLoopOptions: WorkflowContext['agentToolLoop'];
  conversationId: string;
  turnId: string;
  messageIdentity: string;
  calls: PendingToolCall[];
  parallel: boolean;
  signal?: AbortSignal;
  runId?: string;
  executeCall?: (call: PendingToolCall, invocation: ToolInvocationContext) => Promise<ToolRunRow>;
}): AsyncGenerator<AgentLoopStep, void, unknown> {
  const {
    context,
    agentToolLoopOptions,
    conversationId,
    turnId,
    messageIdentity,
    calls,
    parallel,
    signal,
    runId,
  } = options;
  const execute = (call: PendingToolCall) => {
    const invocation: ToolInvocationContext = {
      conversationId,
      ...(runId === undefined ? {} : { runId }),
      ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
      ...(signal === undefined ? {} : { signal }),
    };
    return options.executeCall?.(call, invocation) ?? executeWithGuards(context, conversationId, call, invocation);
  };
  signal?.throwIfAborted();

  if (parallel) {
    // Fail-fast rejection would release the conversation while sibling tools
    // could still be mutating it. Preserve their actual outcomes in call order.
    const settled = await Promise.allSettled(
      calls.map(async call => execute(call)),
    );
    // A yield is also a cancellation boundary. Pair every persisted assistant
    // call with its result before yielding or propagating the interruption.
    const results: CompletedToolCall[] = [];
    for (const [callIndex, call] of calls.entries()) {
      assertBatchWritable(signal);
      const result = settled[callIndex];
      const row = result.status === 'fulfilled'
        ? result.value
        : { text: 'Tool execution did not return a result. Its effects are unknown.', isError: true };
      await persistToolResult(context, conversationId, turnId, messageIdentity, callIndex, call, row);
      results.push({ ...row, call, callIndex });
    }
    signal?.throwIfAborted();
    const failure = settled.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    for (const row of results) {
      signal?.throwIfAborted();
      yield toolStep(row, true);
    }
    for (const row of results) {
      signal?.throwIfAborted();
      await persistTerminalAwaitCompletion(
        context,
        agentToolLoopOptions,
        conversationId,
        turnId,
        messageIdentity,
        row.callIndex,
        row.call,
        row,
        signal,
      );
    }
    return;
  }

  for (const [callIndex, call] of calls.entries()) {
    signal?.throwIfAborted();
    const row = await execute(call);
    // The consumer can interrupt or close the generator at the yield. Record
    // a finished write first, respecting the same lease fence as parallel calls.
    assertBatchWritable(signal);
    await persistToolResult(context, conversationId, turnId, messageIdentity, callIndex, call, row);
    signal?.throwIfAborted();
    const completed = { call, callIndex, ...row };
    yield toolStep(completed, false);
    signal?.throwIfAborted();
    await persistTerminalAwaitCompletion(
      context,
      agentToolLoopOptions,
      conversationId,
      turnId,
      messageIdentity,
      callIndex,
      call,
      row,
      signal,
    );
  }
}

function waitForAbortable<T>(operation: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return Promise.resolve(operation);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReason(signal));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(operation).then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error('Tool operation failed'));
      },
    );
  });
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Operation aborted', 'AbortError');
}
