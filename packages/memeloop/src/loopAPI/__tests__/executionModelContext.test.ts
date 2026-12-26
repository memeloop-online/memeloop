import { describe, expect, it, vi } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { type AgentDefinition } from '../../agent/types.js';
import { type ChatMessage, type ConversationCompactionEvent, projectChatMessageParts } from '../../conversation/index.js';
import { ProviderRegistry } from '../../llm/providerRegistry.js';
import type { PortableLlmRequest } from '../../llm/request.js';
import type { CompactionCandidatePage, ConversationReadCallOptions, GetCompactionCandidatePageOptions } from '../../storage/ports.js';
import type { ILLMProvider, WorkflowContext } from '../../types.js';
import { createDefaultCompactionPolicy } from '../agent-tool-loop/defaultWorkflow.js';
import { loadAgentExecutionModelContext, prepareAgentExecutionModelRequest } from '../agent-tool-loop/executionModelContext.js';
import { estimateRequestTokens, modelInputBudget } from '../agent-tool-loop/modelRequestBudget.js';
import { compactBeforeEdit, loadWorkflowModelContext, prepareWorkflowModelRequest } from '../agent-tool-loop/workflowCompaction.js';

const CONVERSATION_ID = 'execution-context-conversation';

function message(sequence: number, role: ChatMessage['role']): ChatMessage {
  const turnSequence = role === 'user' ? sequence : sequence - 1;
  return {
    messageId: `message-${sequence}`,
    turnId: `message-${turnSequence}`,
    conversationId: CONVERSATION_ID,
    originNodeId: 'node-source',
    originSequence: sequence,
    timestamp: sequence,
    lamportClock: sequence,
    role,
    content: `content-${sequence}`,
    parts: [{ type: 'text', text: `content-${sequence}` }],
  };
}

function definition(): AgentDefinition {
  return {
    id: 'definition-exact',
    name: 'Exact route',
    description: '',
    contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Continue exactly.' }] },
    toolPolicy: { allowedTools: [] },
    modelConfig: { providerId: 'provider-exact', modelId: 'logical-exact' },
    version: '1',
  };
}

function toolTurn(history: ChatMessage[], result: string): void {
  for (const [index, item] of history.entries()) {
    if (index === 0) continue;
    const toolCallId = `tool-${Math.ceil(index / 2)}`;
    const call = index % 2 === 1;
    const parts: ChatMessage['parts'] = call
      ? [{ type: 'tool-call', toolCallId, toolName: 'lookup', arguments: {} }]
      : [{ type: 'tool-result', toolCallId, toolName: 'lookup', result }];
    const projection = projectChatMessageParts(parts);
    Object.assign(item, {
      role: call ? 'assistant' : 'tool',
      turnId: history[0].turnId,
      parts,
      content: projection.content,
      ...(projection.toolCalls ? { toolCalls: projection.toolCalls } : {}),
    });
  }
}

function contextFixture(messageCount = 6) {
  const source = Array.from(
    { length: messageCount },
    (_, index) => message(index + 1, index % 2 === 0 ? 'user' : 'assistant'),
  );
  const agentDefinition = definition();
  const storage = createTestStorage({
    messages: [...source],
    conversations: new Map([[CONVERSATION_ID, {
      conversationId: CONVERSATION_ID,
      title: '',
      lastMessagePreview: source.at(-1)!.content,
      lastMessageTimestamp: 6,
      messageCount: source.length,
      originNodeId: 'node-source',
      originClock: 6,
      definitionId: agentDefinition.id,
      isUserInitiated: true,
    }]]),
  }, {
    getAgentDefinition: vi.fn(async id => id === agentDefinition.id ? agentDefinition : null),
  });
  storage.getCompactionCandidatePage = vi.fn(async (
    _conversationId: string,
    options: GetCompactionCandidatePageOptions,
    callOptions?: ConversationReadCallOptions,
  ): Promise<CompactionCandidatePage> => {
    callOptions?.signal?.throwIfAborted();
    const covered = options.afterCoveredVersion['node-source'] ?? 0;
    const before = options.beforeDisplayCursor?.timestamp ?? Number.POSITIVE_INFINITY;
    const eligible = source.filter(item => item.originSequence > covered && item.timestamp < before);
    const messages = eligible.slice(0, options.maxMessages);
    const last = messages.at(-1);
    const newlyCoveredMessageCountByOrigin: Record<string, number> = last
      ? { 'node-source': messages.length }
      : {};
    const newlyCoveredUserTurnCountByOrigin: Record<string, number> = last
      ? { 'node-source': messages.filter(item => item.role === 'user').length }
      : {};
    return {
      messages,
      nextCoveredVersion: last ? { 'node-source': last.originSequence } : { ...options.afterCoveredVersion },
      newlyCoveredMessageCountByOrigin,
      newlyCoveredUserTurnCountByOrigin,
      hasMore: eligible.length > messages.length,
    };
  });
  storage.getRetainedCompactionControls = vi.fn(async (
    _conversationId: string,
    _options: unknown,
    callOptions?: { signal?: AbortSignal },
  ) => {
    callOptions?.signal?.throwIfAborted();
    return {
      items: storage.state.events.filter(
        (event): event is ConversationCompactionEvent => event.kind === 'compaction',
      ),
      hasMore: false,
      invalidated: false,
    };
  });

  const chat = vi.fn(async function*(request: PortableLlmRequest) {
    expect(request.providerId).toBe('provider-exact');
    expect(request.logicalModelId).toBe('logical-exact');
    expect(request.wireModelId).toBe('wire-exact');
    expect(request.apiMode).toBe('responses');
    yield { type: 'text-delta' as const, id: 'summary', text: 'persistent exact route summary' };
    yield { type: 'finish' as const, finishReason: 'stop' };
  });
  const provider: ILLMProvider = { name: 'provider-exact', chat };
  const registry = new ProviderRegistry();
  registry.register({ ownerId: 'test', kind: 'host' }, provider, {
    models: [{ modelId: 'logical-exact', wireModelId: 'wire-exact', apiMode: 'responses', limit: { context: 258_000, input: 251_000, output: 4096 } }],
  });
  const context = {
    storage,
    llmProvider: provider,
    modelProviderRegistry: registry,
    localNodeId: 'node-local',
    tools: {},
    syncAdapters: [],
    network: { start: vi.fn(), stop: vi.fn() },
  } as unknown as WorkflowContext;
  return { context, storage, chat };
}

describe('loadAgentExecutionModelContext', () => {
  it('hands off the complete old prompt and appends no artificial user turn before an edit', async () => {
    const { context, storage, chat } = contextFixture();
    const options = { conversationId: CONVERSATION_ID, definitionId: definition().id, signal: new AbortController().signal };
    const old = await prepareAgentExecutionModelRequest(context, { ...options, stream: true });
    await compactBeforeEdit(context, options);
    expect(chat).toHaveBeenCalledOnce();
    expect(chat.mock.calls[0][0].messages.slice(0, -1)).toEqual(old.prepared.request.messages);
    expect(storage.state.events.map(event => event.kind)).toEqual(['compaction']);
    await compactBeforeEdit(context, options);
    expect(chat).toHaveBeenCalledOnce();
  });

  it('does not commit an idle handoff on identity drift or provider failure', async () => {
    const { context, storage, chat } = contextFixture();
    const options = { conversationId: CONVERSATION_ID, definitionId: definition().id, signal: new AbortController().signal };
    await expect(compactBeforeEdit(context, { ...options, definitionId: 'other' })).rejects.toThrow('identity changed');
    expect(chat).not.toHaveBeenCalled();
    chat.mockImplementationOnce(() => {
      throw new Error('offline');
    });
    await expect(compactBeforeEdit(context, options)).rejects.toThrow();
    expect(storage.state.events).toEqual([]);
  });

  it('uses one frozen route and reuses durable compaction across repeated loads', async () => {
    const { context, storage, chat } = contextFixture();
    const signal = new AbortController().signal;
    const first = await loadAgentExecutionModelContext(context, {
      workMode: 'foreground',
      conversationId: CONVERSATION_ID,
      signal,
      recentTurnsToKeep: 1,
    });
    const second = await loadAgentExecutionModelContext(context, {
      conversationId: CONVERSATION_ID,
      signal,
      recentTurnsToKeep: 1,
    });

    expect(first.route).toMatchObject({
      providerId: 'provider-exact',
      modelId: 'logical-exact',
      wireModelId: 'wire-exact',
      apiMode: 'responses',
    });
    expect(first.messages.map(item => item.content)).toEqual([
      'persistent exact route summary',
      'content-5',
      'content-6',
    ]);
    expect(second.messages.map(item => item.content)).toEqual(first.messages.map(item => item.content));
    expect(chat).toHaveBeenCalledTimes(1);
    expect(storage.state.events.filter(event => event.kind === 'compaction')).toHaveLength(1);
  });

  it('honors cancellation before definition, route, or history work', async () => {
    const { context, chat } = contextFixture();
    const abortController = new AbortController();
    abortController.abort(new Error('closed'));

    await expect(loadAgentExecutionModelContext(context, {
      conversationId: CONVERSATION_ID,
      signal: abortController.signal,
    })).rejects.toThrow('closed');
    expect(chat).not.toHaveBeenCalled();
  });

  it('forwards pending progress to the host and permits a later bounded background slice', async () => {
    const { context, storage, chat } = contextFixture(300);
    const continuation = vi.fn();
    const signal = new AbortController().signal;

    await expect(loadAgentExecutionModelContext(context, {
      conversationId: CONVERSATION_ID,
      signal,
      recentTurnsToKeep: 1,
      workMode: 'foreground',
      onCompactionContinuationNeeded: continuation,
    })).rejects.toMatchObject({
      code: 'CONTEXT_COMPACTION_PENDING',
      progress: { processedMessages: 200, providerCalls: 4 },
    });
    await Promise.resolve();
    expect(continuation).toHaveBeenCalledOnce();
    expect(storage.state.events.filter(event => event.kind === 'compaction')).toHaveLength(4);

    const resumed = await loadAgentExecutionModelContext(context, {
      conversationId: CONVERSATION_ID,
      signal,
      recentTurnsToKeep: 1,
      workMode: 'background',
      workBudget: { maxProviderCalls: 8, maxWorkPages: 10 },
    });

    expect(resumed.messages.at(-1)?.messageId).toBe('message-300');
    expect(chat).toHaveBeenCalledTimes(6);
    expect(storage.state.events.filter(event => event.kind === 'compaction')).toHaveLength(6);
  });

  it('prepares preview input with the same loaded route and runtime view', async () => {
    const { context, storage, chat } = contextFixture(66);
    const agentDefinition = definition();
    const resolveAgentRuntimeView = vi.fn(async (_conversationId: string, messages: ChatMessage[]) => ({
      ...agentDefinition,
      id: CONVERSATION_ID,
      agentDefId: agentDefinition.id,
      messages,
      status: { state: 'working' as const },
      created: new Date(0),
    }));
    context.resolveAgentRuntimeView = resolveAgentRuntimeView;

    const result = await prepareAgentExecutionModelRequest(context, {
      conversationId: CONVERSATION_ID,
      signal: new AbortController().signal,
      recentTurnsToKeep: 1,
      stream: true,
      inputText: 'preview input',
      workMode: 'foreground',
    });

    expect(result.messages).toHaveLength(66);
    expect(chat).not.toHaveBeenCalled();
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
    expect(modelInputBudget(result.route)).toBe(251_000);
    expect(modelInputBudget({ ...result.route, limit: { context: 258_000, output: 4096 } })).toBe(253_904);
    expect(resolveAgentRuntimeView).toHaveBeenCalledWith(CONVERSATION_ID, result.messages);
    expect(result.prepared.route).toBe(result.route);
    expect(result.prepared.request).toMatchObject({
      providerId: 'provider-exact',
      logicalModelId: 'logical-exact',
      wireModelId: 'wire-exact',
      stream: true,
    });
    expect(result.prepared.request.messages.at(-1)).toEqual({
      role: 'user',
      content: 'preview input',
    });
  });
});

describe('workflow-selected compaction', () => {
  const policy = createDefaultCompactionPolicy({ threshold: 0.01 });
  const options = { conversationId: CONVERSATION_ID, signal: new AbortController().signal, stream: true, policy };

  it('keeps 33 small turns without paying for a summary merely because a page ended', async () => {
    const { context, chat, storage } = contextFixture(66);
    const loaded = await loadWorkflowModelContext(context, options);
    const result = await prepareWorkflowModelRequest(context, loaded, options);
    expect(result.messages).toHaveLength(66);
    expect(chat).not.toHaveBeenCalled();
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
  });

  it('reuses the compiled model, conversation key, tool schemas and original role sequence', async () => {
    const { context, chat, storage } = contextFixture(67);
    const loaded = await loadWorkflowModelContext(context, options);
    loaded.route = { ...loaded.route, limit: { context: 5000 } };
    loaded.definition = { ...loaded.definition, toolPolicy: { allowedTools: ['test-tool'] } };
    const baseline = await prepareWorkflowModelRequest(context, loaded, { ...options, policy: undefined });
    const result = await prepareWorkflowModelRequest(context, loaded, options);
    expect(chat).toHaveBeenCalledOnce();
    const request = chat.mock.calls[0][0];
    expect(request.tools).toHaveLength(1);
    expect(request.tools).toEqual(baseline.prepared.request.tools);
    expect(request.messages.slice(0, -1)).toEqual(baseline.prepared.request.messages);
    expect(request.conversationId).toBe(CONVERSATION_ID);
    expect(request.messages.at(-1)?.content).toContain('only the history');
    expect(result.messages.at(-1)?.content).toBe('content-67');
    expect(result.messages[0].content).toBe('persistent exact route summary');
    expect(storage.appendLocalEvent).toHaveBeenCalledOnce();
    const restored = await loadWorkflowModelContext(context, options);
    expect(restored.messages.map(item => item.messageId)).toEqual(result.messages.map(item => item.messageId));
    expect(chat).toHaveBeenCalledOnce();
  });

  it('folds multiple small-model pages into one handoff and never includes the pending draft', async () => {
    const { context, storage, chat } = contextFixture(67);
    const loaded = await loadWorkflowModelContext(context, options);
    const cold = vi.fn(async function*(request: PortableLlmRequest) {
      expect(request.conversationId).toBe(CONVERSATION_ID);
      expect(request.logicalModelId).toBe('small');
      expect(request.toolChoice).toBe('none');
      expect(request.messages).toHaveLength(1);
      expect(request.messages[0].content).not.toContain('content-67');
      yield { type: 'text-delta' as const, id: 'summary', text: 'small model continuity summary' };
      yield { type: 'finish' as const, finishReason: 'stop' };
    });
    context.resolveSmallModelRoute = vi.fn(async () => ({
      ...loaded.route,
      modelId: 'small',
      provider: { name: 'provider-exact', chat: cold },
    }));
    const result = await loadWorkflowModelContext(context, { ...options, compactFirst: true, pendingMessageId: 'message-67' });
    const normal = await prepareWorkflowModelRequest(context, result, { ...options, compactFirst: true });
    expect(cold).toHaveBeenCalledTimes(2);
    expect(cold.mock.calls[1][0].messages[0].content).toContain('small model continuity summary');
    expect(chat).not.toHaveBeenCalled();
    expect(storage.appendLocalEvent).toHaveBeenCalledOnce();
    expect(normal.prepared.request.messages.filter(message => message.content === 'content-67')).toHaveLength(1);
    expect(normal.prepared.route.modelId).toBe('logical-exact');
  });

  it('does not resolve the small model for a fresh conversation', async () => {
    const { context, chat, storage } = contextFixture(1);
    context.resolveSmallModelRoute = vi.fn();
    const result = await loadWorkflowModelContext(context, { ...options, compactFirst: true, pendingMessageId: 'message-1' });
    expect(result.messages[0].content).toBe('content-1');
    expect(context.resolveSmallModelRoute).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
  });

  it('only switches to an exact knowledge reference after verified readback', async () => {
    const { context, storage } = contextFixture(9);
    const loaded = await loadWorkflowModelContext(context, options);
    loaded.route = { ...loaded.route, limit: { context: 5000 } };
    const writeAndRead = vi.fn<NonNullable<WorkflowContext['workflowKnowledge']>['writeAndRead']>()
      .mockRejectedValueOnce(new Error('readback failed'))
      .mockResolvedValue('wiki://dedicated/note?revision=42');
    context.workflowKnowledge = { writeAndRead };
    const handoff = { ...options, policy: createDefaultCompactionPolicy({ threshold: 0.01, noteHandoff: true }) };
    await expect(prepareWorkflowModelRequest(context, loaded, handoff)).rejects.toMatchObject({ code: 'CONTEXT_COMPACTION_FAILED' });
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
    const result = await prepareWorkflowModelRequest(context, loaded, handoff);
    expect(writeAndRead.mock.calls[0][0].title).toBe(writeAndRead.mock.calls[1][0].title);
    expect(writeAndRead.mock.calls[0][0].text).toBe('persistent exact route summary');
    expect(result.messages[0].content).toContain('wiki://dedicated/note?revision=42');
    expect(result.messages[0].content).not.toContain('persistent exact route summary');
    expect(storage.appendLocalEvent).toHaveBeenCalledOnce();
  });

  it('uses minimal knowledge recovery instead of retaining 60% of a long active conversation', async () => {
    const { context, storage, chat } = contextFixture(126);
    toolTurn(storage.state.messages.slice(120, 125), 'verified result');
    const supplement = storage.state.messages[125];
    supplement.role = 'user';
    supplement.turnId = supplement.messageId;
    supplement.metadata = { supplementToRunId: 'active' };
    context.workflowKnowledge = { writeAndRead: vi.fn(async () => 'wiki://dedicated/active?revision=8') };
    const loaded = await loadWorkflowModelContext(context, options);
    const baseline = await prepareWorkflowModelRequest(context, loaded, { ...options, policy: undefined });
    const input = Math.floor(estimateRequestTokens(baseline.prepared.request) / 0.86);
    loaded.route = { ...loaded.route, limit: { input } };
    const result = await prepareWorkflowModelRequest(context, loaded, {
      ...options,
      policy: createDefaultCompactionPolicy({ noteHandoff: true }),
    });
    expect(chat).toHaveBeenCalledOnce();
    expect(chat.mock.calls[0][0].messages.at(-1)?.content).toContain('tool-2');
    expect(result.messages[0].content).toContain('wiki://dedicated/active?revision=8');
    expect(result.messages.slice(1).map(item => item.messageId)).toEqual(['message-121', 'message-124', 'message-125', 'message-126']);
    expect(result.prepared.request.messages.slice(-4).map(item => item.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    const restored = await loadWorkflowModelContext(context, options);
    expect(restored.messages.map(item => item.messageId)).toEqual(result.messages.map(item => item.messageId));
    expect(context.workflowKnowledge.writeAndRead).toHaveBeenCalledOnce();
  });

  it('keeps the original active task and a complete last tool batch across reload', async () => {
    const { context, storage, chat } = contextFixture(5);
    toolTurn(storage.state.messages, 'test result');
    const loaded = await loadWorkflowModelContext(context, options);
    loaded.route = { ...loaded.route, limit: { context: 5000 } };
    const result = await prepareWorkflowModelRequest(context, loaded, options);
    expect(chat.mock.calls[0][0].messages.at(-1)?.content).toContain('tool-2');
    expect(result.messages.slice(1).map(item => item.messageId)).toEqual(['message-1', 'message-4', 'message-5']);
    const restored = await loadWorkflowModelContext(context, options);
    expect(restored.messages.map(item => item.messageId)).toEqual(result.messages.map(item => item.messageId));
    expect(result.prepared.request.messages.slice(-3).map(item => item.role)).toEqual(['user', 'assistant', 'tool']);
  });

  it('cuts inside an active tool turn when a small prior turn cannot free enough space', async () => {
    const { context, storage, chat } = contextFixture(7);
    toolTurn(storage.state.messages.slice(2), 'material result '.repeat(40));
    const loaded = await loadWorkflowModelContext(context, options);
    loaded.route = { ...loaded.route, limit: { context: 5000 } };
    const result = await prepareWorkflowModelRequest(context, loaded, options);
    expect(chat.mock.calls[0][0].messages.at(-1)?.content).toContain('tool-2');
    expect(result.messages.slice(1).map(item => item.messageId)).toEqual(['message-3', 'message-6', 'message-7']);
  });

  it('keeps the original user and all pending supplements outside the summarized prefix', async () => {
    const { context, storage } = contextFixture(5);
    for (const item of storage.state.messages.slice(3)) {
      item.role = 'user';
      item.turnId = item.messageId;
      item.metadata = { supplementToRunId: 'active' };
    }
    const loaded = await loadWorkflowModelContext(context, options);
    loaded.route = { ...loaded.route, limit: { context: 5000 } };
    const result = await prepareWorkflowModelRequest(context, loaded, options);
    expect(result.messages.slice(1).map(item => item.messageId)).toEqual(['message-3', 'message-4', 'message-5']);
  });

  it.each([true, false])('does not pay for compaction when the draft alone exceeds the window (manual=%s)', async compactFirst => {
    const { context, storage, chat } = contextFixture(3);
    const draft = storage.state.messages[2];
    draft.content = 'draft'.repeat(1000);
    draft.parts = [{ type: 'text', text: draft.content }];
    const base = await loadWorkflowModelContext(context, options);
    const route = { ...base.route, limit: { input: 500 } };
    const request = async () => {
      const loaded = await loadWorkflowModelContext(context, { ...options, pendingMessageId: draft.messageId, compactFirst, route });
      return prepareWorkflowModelRequest(context, loaded, { ...options, compactFirst });
    };
    await expect(request()).rejects.toMatchObject({ code: 'CONTEXT_BUDGET_EXCEEDED' });
    expect(chat).not.toHaveBeenCalled();
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
  });

  it.each([true, false])('rechecks the final request when the generated summary is itself too large (manual=%s)', async compactFirst => {
    const { context, chat } = contextFixture(3);
    chat.mockImplementationOnce(async function*() {
      yield { type: 'text-delta' as const, id: 'summary', text: 'summary'.repeat(500) };
      yield { type: 'finish' as const, finishReason: 'stop' };
    });
    const base = await loadWorkflowModelContext(context, options);
    const route = { ...base.route, limit: { input: 600 } };
    const loaded = await loadWorkflowModelContext(context, { ...options, pendingMessageId: 'message-3', compactFirst, route });
    await expect(prepareWorkflowModelRequest(context, loaded, { ...options, compactFirst })).rejects.toMatchObject({ code: 'CONTEXT_BUDGET_EXCEEDED' });
    expect(chat).toHaveBeenCalledOnce();
  });

  it('does not commit a provider-truncated summary', async () => {
    const { context, storage, chat } = contextFixture(3);
    chat.mockImplementationOnce(async function*() {
      yield { type: 'text-delta' as const, id: 'summary', text: 'Partial decisions and some missing' };
      yield { type: 'finish' as const, finishReason: 'length' };
    });
    await expect(loadWorkflowModelContext(context, { ...options, pendingMessageId: 'message-3', compactFirst: true }))
      .rejects.toMatchObject({ code: 'CONTEXT_COMPACTION_FAILED' });
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
  });

  it('shortens a giant tool result only on the wire and retains its durable ID', async () => {
    const { context, storage } = contextFixture(3);
    toolTurn(storage.state.messages, '界'.repeat(8000));
    const loaded = await loadWorkflowModelContext(context, options);
    loaded.route = { ...loaded.route, limit: { context: 2000 } };
    const result = await prepareWorkflowModelRequest(context, loaded, options);
    expect(JSON.stringify(result.prepared.request.messages.at(-1))).toContain('message-3');
    expect(JSON.stringify(result.prepared.request.messages.at(-1)).length).toBeLessThan(1024);
    expect(storage.state.messages[2].content).toContain('界'.repeat(8000));
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'rewrite'])('never commits an in-flight summary after %s', async (reason) => {
    const { context, storage, chat } = contextFixture(7);
    const controller = new AbortController();
    chat.mockImplementationOnce(async function*() {
      if (reason === 'cancel') controller.abort(new Error('cancelled by user'));
      else storage.state.messages.splice(6, 1);
      yield { type: 'text-delta' as const, id: 'summary', text: 'must not become durable' };
      yield { type: 'finish' as const, finishReason: 'stop' };
    });
    await expect(loadWorkflowModelContext(context, {
      ...options,
      compactFirst: true,
      pendingMessageId: 'message-7',
      signal: controller.signal,
    })).rejects.toThrow();
    expect(chat).toHaveBeenCalledOnce();
    expect(storage.appendLocalEvent).not.toHaveBeenCalled();
  });
});
