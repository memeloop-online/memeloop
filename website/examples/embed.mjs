// Node 24+ with memeloop installed: node embed.mjs
// In a built checkout, from packages/memeloop: node --input-type=module < ../../website/examples/embed.mjs
// For script discovery and a live TiddlyWiki, see wiki.mjs. Both demos use an offline provider.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildConversationFullContentMessagePage,
  buildConversationMessagePage,
  conversationEventToMessage,
  createMemeLoopRuntime,
  normalizeCanonicalConversationEvent,
  ProviderRegistry,
} from 'memeloop';

const persona = {
  id: 'shop:assistant',
  name: 'Shop assistant',
  description: 'Answer inventory questions.',
  workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
  contributions: {
    prompts: [{
      id: 'system', role: 'system',
      text: 'Call lookupStock for stock counts. Report the returned count.',
    }],
  },
};

// This host wants to test the native tool round trip, not script discovery.
const definition = {
  ...persona,
  toolPolicy: { allowedTools: ['lookupStock'], disabledTools: ['run-tool-script'] },
};

// A single-node, append-only subset of FullAgentStorage for this demo.
function createStorage() {
  const sessions = new Map();
  const events = new Map();
  return {
    async getAgentDefinition(id) {
      return id === definition.id ? definition : null;
    },
    async getConversationMeta(id) {
      return sessions.get(id)?.meta ?? null;
    },
    async getRetainedCompactionControls() {
      return { items: [], hasMore: false, invalidated: false };
    },
    async getCompactionCandidatePage(id, { afterCoveredVersion }) {
      // The two short turns fit entirely in the recent-message window.
      assert.ok(sessions.get(id).messages.length <= 5);
      return {
        messages: [], nextCoveredVersion: afterCoveredVersion, hasMore: false,
        newlyCoveredMessageCountByOrigin: {}, newlyCoveredUserTurnCountByOrigin: {},
      };
    },
    async appendLocalEvent(draft) {
      const id = draft.conversationId;
      const session = sessions.get(id) ?? { messages: [], revision: 0 };
      const existing = events.get(draft.eventId);
      const clock = existing?.lamportClock ?? session.revision + 1;
      const event = normalizeCanonicalConversationEvent({
        ...draft, originSequence: clock, lamportClock: clock,
      });
      if (existing) {
        assert.deepEqual(event, existing);
        return existing;
      }
      if (event.kind === 'metadataPatch') {
        session.meta = {
          conversationId: id, originNodeId: event.originNodeId, messageCount: 0,
          lastMessagePreview: '', lastMessageTimestamp: event.timestamp,
          ...session.meta, ...event.patch,
        };
      } else if (event.kind === 'message') {
        const message = conversationEventToMessage(event);
        session.messages.push(message);
        session.meta.messageCount++;
        session.meta.lastMessagePreview = message.content;
        session.meta.lastMessageTimestamp = message.timestamp;
      } else {
        throw new Error(`Unsupported demo event: ${event.kind}`);
      }
      session.meta.originClock = clock;
      session.revision = clock;
      events.set(event.eventId, event);
      sessions.set(id, session);
      return event;
    },
    async getMessagePage(id, options) {
      const { messages, revision } = sessions.get(id);
      return buildConversationMessagePage(messages, id, options, String(revision));
    },
    async getFullContentMessagePage(id, options) {
      const { messages, revision } = sessions.get(id);
      return buildConversationFullContentMessagePage(messages, id, options, String(revision));
    },
    async getMessageById(id, messageId) {
      return sessions.get(id)?.messages.find(m => m.messageId === messageId) ?? null;
    },
  };
}

const catalog = new Map();
const tools = {
  registerTool(id, execute, schema) { catalog.set(id, { execute, schema }); },
  getTool: id => catalog.get(id)?.execute,
  getToolParameterSchema: id => catalog.get(id)?.schema,
  listTools: () => [...catalog.keys()],
};
let lookups = 0;
tools.registerTool('lookupStock', async args => {
  if (args.sku !== 'A1' || Object.keys(args).length !== 1) throw new Error('Invalid SKU');
  lookups++;
  return { result: '7' };
}, {
  type: 'object', properties: { sku: { type: 'string', enum: ['A1'] } },
  required: ['sku'], additionalProperties: false,
});

// Only the provider is scripted. The runtime must supply the tool result and history.
const route = { modelId: 'stock', wireModelId: 'local-stock-v1', apiMode: 'chat-completions' };
let requests = 0;
let followUpSignal;
const provider = {
  name: 'offline',
  async *chat(request) {
    requests++;
    assert.equal(request.providerId, 'offline');
    assert.equal(request.logicalModelId, route.modelId);
    assert.equal(request.wireModelId, route.wireModelId);
    assert.equal(request.stream, true);
    const last = request.messages.at(-1);
    if (requests === 1) {
      assert.equal(last.role, 'user');
      assert.deepEqual(request.tools.map(t => t.name), ['lookupStock']);
      const [tool] = request.tools;
      assert.deepEqual(tool.inputSchema.required, ['sku']);
      yield { type: 'tool-call', toolCallId: 'stock-1', toolName: tool.name, input: { sku: 'A1' } };
      yield { type: 'finish', finishReason: 'tool-calls' };
      return;
    }
    if (requests === 2) {
      assert.equal(last.role, 'tool');
      const [result] = last.content;
      assert.equal(result.type, 'tool-result');
      assert.equal(result.toolCallId, 'stock-1');
      assert.equal(result.toolName, 'lookupStock');
      assert.deepEqual(result.output, { type: 'text', value: '7' });
      yield { type: 'text-delta', id: 'answer', text: 'A1: ' };
      yield { type: 'text-delta', id: 'answer', text: `${result.output.value} left.` };
    } else {
      assert.equal(requests, 3);
      assert.equal(last.role, 'user');
      assert.deepEqual(request.messages.at(-2), { role: 'assistant', content: 'A1: 7 left.' });
      followUpSignal = request.signal;
      yield { type: 'text-delta', id: 'follow-up', text: 'Checking...' };
      await delay(2000, undefined, { signal: request.signal });
      yield { type: 'text-delta', id: 'follow-up', text: 'Too late!' };
    }
    yield { type: 'finish', finishReason: 'stop' };
  },
};

const modelProviderRegistry = new ProviderRegistry();
modelProviderRegistry.register({ kind: 'host', ownerId: 'shop' }, provider, { models: [route] });
const storage = createStorage();
const runtime = createMemeLoopRuntime({
  localNodeId: 'shop-demo', storage, tools, modelProviderRegistry,
  defaultModelConfig: { providerId: provider.name, modelId: route.modelId },
}, { allowEphemeralRunState: true });

// One active send per conversation. Hold early updates until we know the run ID.
async function send(conversationId, message, { onText, signal }) {
  signal.throwIfAborted();
  const terminal = Promise.withResolvers();
  const early = [];
  let handle;
  function receive(update) {
    if (!handle) {
      early.push(update);
      return;
    }
    if (update.runId !== handle.runId) return;
    if (update.type === 'agent-step' && !signal.aborted) {
      const { type, data } = update.step;
      if (type === 'message' && data.type === 'text-delta') onText(data.text);
    } else if (['agent-done', 'agent-error', 'cancelled'].includes(update.type)) {
      terminal.resolve(update);
    }
  }
  const off = runtime.subscribeToUpdates(conversationId, receive);
  const stop = () => { runtime.cancelRun(handle.runId).catch(terminal.reject); };
  try {
    handle = await runtime.sendMessage({ conversationId, message });
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    for (const update of early) receive(update);
    const update = await terminal.promise;
    if (update.type === 'agent-error') throw new Error(update.error.messageKey);
    return await runtime.getRunStatus(handle.runId);
  } finally {
    signal.removeEventListener('abort', stop);
    off();
  }
}

try {
  const { conversationId } = await runtime.createAgent({ definitionId: definition.id });
  const chunks = [];
  const first = await send(conversationId, 'How many A1 are left?', {
    signal: AbortSignal.timeout(5000),
    onText(text) {
      chunks.push(text);
      process.stdout.write(text);
    },
  });
  assert.equal(first.state, 'completed');
  assert.deepEqual(chunks, ['A1: ', '7 left.']);
  console.log(` [${first.state}]`);
  const page = await storage.getFullContentMessagePage(conversationId, { limit: 10, maxBytes: 65536 });
  assert.deepEqual(page.items.map(m => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(page.items.at(-1).content, 'A1: 7 left.');

  const stop = new AbortController();
  const second = await send(conversationId, 'Check again.', {
    signal: stop.signal,
    onText(text) {
      process.stdout.write(text);
      stop.abort(); // Simulate pressing Stop on the first chunk.
    },
  });
  assert.equal(second.state, 'cancelled');
  assert.equal(followUpSignal.aborted, true);
  console.log(` [${second.state}]`);
  assert.equal(lookups, 1);
  assert.equal(requests, 3);
  console.log('OK: 1 tool call, 3 model requests, 1 conversation');
} finally {
  await runtime.dispose();
}
