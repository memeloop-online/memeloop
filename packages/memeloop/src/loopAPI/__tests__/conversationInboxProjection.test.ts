import { expect, it, vi } from 'vitest';
import { createInboxFixture } from '../../__tests__/conversationInboxFixture.js';
import { createConversationInbox } from '../../agent-management/conversationInbox.js';
import { ProviderRegistry } from '../../llm/providerRegistry.js';
import type { PortableLlmRequest } from '../../llm/request.js';
import run from '../../loops/agent-tool-loop/default.mjs';
import type { AgentFrameworkContext, ILLMProvider } from '../../types.js';
import type { AgentToolLoopScript } from '../agent-tool-loop/contracts.js';
import { compileConversationInboxModelContent } from '../agent-tool-loop/inboxModelContent.js';
import { freezeConversationInbox } from '../agent-tool-loop/inboxProjection.js';
import { runAgentToolLoopScript } from '../agent-tool-loop/scriptRunner.js';

const customScript: AgentToolLoopScript = async function*(ctx) {
  const state = ctx.createState();
  const start = await ctx.startTurn(state);
  if (start.action === 'stop') return;
  for (;;) {
    await ctx.freezeInbox(state);
    if ((yield* ctx.runIteration(state)).action === 'stop') return;
  }
};
it.each([['default MJS', run as AgentToolLoopScript], ['custom primitive workflow', customScript]] as const)(
  'freezes inbox tails and preserves actual model request prefixes in %s',
  async (_name, workflow) => {
    const fixture = createInboxFixture();
    const { inbox, host, storage } = fixture;
    await fixture.addSource('early', 'early inbox payload');
    await fixture.addSource('late', 'late inbox payload');
    const delivery = { sourceConversationId: 'source', targetConversationId: 'target', deliveryId: 'early', messageIds: ['early'] };
    await inbox.send(delivery);
    const requests: PortableLlmRequest[] = [];
    const provider: ILLMProvider = {
      name: 'test',
      async *chat(request) {
        requests.push(structuredClone({ ...request, signal: undefined }));
        if (requests.length === 1) {
          await inbox.send({ ...delivery, deliveryId: 'late', messageIds: ['late'] });
          yield { type: 'tool-call', toolCallId: 'call-1', toolName: 'inspect', input: {} } as const;
          yield { type: 'finish', finishReason: 'tool-calls' } as const;
        } else {
          yield { type: 'text-delta', id: 'answer', text: 'finished' } as const;
          yield { type: 'finish', finishReason: 'stop' } as const;
        }
      },
    };
    const registry = new ProviderRegistry();
    registry.register({ ownerId: 'host', kind: 'host' }, provider, { models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }] });
    const context: AgentFrameworkContext = {
      storage,
      conversationInbox: inbox,
      llmProvider: provider,
      modelProviderRegistry: registry,
      defaultModelConfig: { providerId: 'test', modelId: 'model' },
      localNodeId: 'node',
      tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [] },
      syncAdapters: [],
      network: { start: async () => {}, stop: async () => {} },
      agentToolLoop: {},
    };
    const input = { conversationId: 'target', runId: 'run-1', message: 'Please work', userMessage: { messageId: 'user-1', turnId: 'user-1', content: 'Please work' } };
    for await (const _step of runAgentToolLoopScript(workflow, input, context)) { /* drain actual MJS */ }
    expect(requests).toHaveLength(2);
    expect(requests.map(request => request.conversationId)).toEqual(['target', 'target']);
    expect(requests[1].tools).toEqual(requests[0].tools);
    expect(requests[0].messages[0]).toMatchObject({ role: 'system' });
    expect(JSON.stringify(requests[0].messages.at(-1))).toContain('early inbox payload');
    expect(requests[1].messages.slice(0, requests[0].messages.length)).toEqual(requests[0].messages);
    expect(JSON.stringify(requests[0])).not.toContain('late inbox payload');
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('late inbox payload');
    const inboxMessages = () => storage.state.messages.filter(message => message.metadata?.conversationInbox !== undefined);
    expect(inboxMessages()).toHaveLength(2);
    expect(inboxMessages()[0].content).toBe('early inbox payload');
    expect(inboxMessages()[0].parts).toEqual([{ type: 'text', text: 'early inbox payload' }]);
    expect(inboxMessages()[0].metadata?.conversationInbox).toMatchObject({ references: [{ sourceConversationId: 'source', messages: [{ messageId: 'early' }] }] });
    expect(JSON.stringify(requests[0].messages.at(-1))).toContain('conversation_readMessages');
    expect(JSON.stringify(requests[0].messages.at(-1))).toContain('sourceConversationId');
    context.conversationInbox = createConversationInbox(host);
    await freezeConversationInbox(context, input, { iteration: 0 });
    expect(inboxMessages()).toHaveLength(2);
    for await (
      const _step of runAgentToolLoopScript(
        workflow,
        { ...input, runId: 'run-2', userMessage: { messageId: 'user-2', turnId: 'user-2', content: 'Continue' }, message: 'Continue' },
        context,
      )
    ) { /* next busy batch */ }
    expect(inboxMessages()).toHaveLength(2);
    expect(JSON.stringify(requests.at(-1))).toContain('late inbox payload');
    fixture.database.close();
  },
);

it('recovers a claimed batch after projection failure without absorbing later arrivals', async () => {
  const fixture = createInboxFixture();
  await fixture.addSource('early', 'early');
  await fixture.addSource('late', 'late');
  const request = { sourceConversationId: 'source', targetConversationId: 'target', deliveryId: 'early', messageIds: ['early'] };
  await fixture.inbox.send(request);
  const context = { storage: fixture.storage, conversationInbox: fixture.inbox, localNodeId: 'node' } as unknown as AgentFrameworkContext;
  const input = { conversationId: 'target', runId: 'retry-run', message: 'continue' };
  vi.spyOn(fixture.storage, 'appendLocalEventsAtomic').mockRejectedValueOnce(new Error('temporary storage failure'));
  await expect(freezeConversationInbox(context, input, { iteration: 0 })).rejects.toThrow('temporary storage failure');
  await fixture.inbox.send({ ...request, deliveryId: 'late', messageIds: ['late'] });
  await freezeConversationInbox(context, input, { iteration: 0 });
  const projected = fixture.storage.state.messages.filter(message => message.conversationId === 'target' && !message.hidden);
  expect(projected).toHaveLength(1);
  expect(projected[0].content).toContain('early');
  expect(JSON.stringify(projected[0].metadata)).not.toContain('"messageId":"late"');
  await freezeConversationInbox(context, input, { iteration: 1 });
  expect(fixture.storage.state.messages.filter(message => message.conversationId === 'target' && !message.hidden)).toHaveLength(2);
  fixture.database.close();
});

it('shows the summary while retaining frozen source references exclusively in metadata and model context', async () => {
  const fixture = createInboxFixture();
  await fixture.addSource('source-message', 'Original source preview');
  await fixture.inbox.send({
    sourceConversationId: 'source',
    targetConversationId: 'target',
    deliveryId: 'summary-delivery',
    messageIds: ['source-message'],
    summary: 'A short summary',
  });
  const context = { storage: fixture.storage, conversationInbox: fixture.inbox, localNodeId: 'node' } as unknown as AgentFrameworkContext;
  await freezeConversationInbox(context, { conversationId: 'target', runId: 'summary-run', message: 'continue' }, { iteration: 0 });
  const projected = fixture.storage.state.messages.find(message => message.conversationId === 'target')!;
  expect(projected.content).toBe('A short summary');
  expect(projected.parts).toEqual([{ type: 'text', text: 'A short summary' }]);
  const compiled = compileConversationInboxModelContent(projected.metadata?.conversationInbox);
  expect(compiled).toContain('source-message');
  expect(compiled).toContain('Original source preview');
  expect(compiled).toContain('A short summary');
  expect(compileConversationInboxModelContent({ batchId: 'bad', references: [{ messages: [] }] })).toBeUndefined();
  fixture.database.close();
});

it('does not consume inbox deliveries in a custom workflow that only runs iterations', async () => {
  const fixture = createInboxFixture();
  await fixture.addSource('early', 'must stay pending');
  await fixture.inbox.send({ sourceConversationId: 'source', targetConversationId: 'target', deliveryId: 'early', messageIds: ['early'] });
  const requests: PortableLlmRequest[] = [];
  const provider: ILLMProvider = {
    name: 'test',
    async *chat(request) {
      requests.push(request);
      yield { type: 'text-delta', id: 'answer', text: 'done' } as const;
      yield { type: 'finish', finishReason: 'stop' } as const;
    },
  };
  const registry = new ProviderRegistry();
  registry.register({ ownerId: 'host', kind: 'host' }, provider, { models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }] });
  const context: AgentFrameworkContext = {
    storage: fixture.storage,
    conversationInbox: fixture.inbox,
    llmProvider: provider,
    modelProviderRegistry: registry,
    defaultModelConfig: { providerId: 'test', modelId: 'model' },
    localNodeId: 'node',
    tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [] },
    syncAdapters: [],
    network: { start: async () => {}, stop: async () => {} },
  };
  const workflow: AgentToolLoopScript = async function*(ctx) {
    const state = ctx.createState();
    if ((await ctx.startTurn(state)).action === 'stop') return;
    yield* ctx.runIteration(state);
  };
  for await (const _step of runAgentToolLoopScript(workflow, { conversationId: 'target', runId: 'custom', message: 'Work' }, context)) { /* run actual iteration */ }
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests)).not.toContain('must stay pending');
  expect(fixture.storage.state.messages.some(message => message.metadata?.conversationInbox !== undefined)).toBe(false);
  expect((await fixture.inbox.freeze({ conversationId: 'target', batchId: 'later-explicit' })).deliveries).toHaveLength(1);
  fixture.database.close();
});
