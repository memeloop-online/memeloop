// Node 24+, with memeloop, @memeloop/tiddlywiki and tiddlywiki installed: node wiki.mjs
// No network, API key, Wiki folder or HTTP listener. Only the model is scripted.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createWikiHost, wikiPromptTags as tag } from '@memeloop/tiddlywiki';
import { bootWiki } from '@memeloop/tiddlywiki/node';
import {
  buildConversationFullContentMessagePage,
  buildConversationMessagePage,
  conversationEventToMessage,
  createMemeLoopRuntime,
  createSessionBridgeClient,
  createSessionBridgeHandler,
  normalizeCanonicalConversationEvent,
  ProviderRegistry,
} from 'memeloop';

const conversationId = 'calendar-demo';
const definition = {
  id: 'demo:calendar', name: 'Calendar assistant', description: 'Manage calendar entries.',
  workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
  contributions: {
    prompts: [{ id: 'system', role: 'system', text: 'Discover available tools. Confirm calendar changes by querying the calendar.' }],
  },
};

// Only this example's trusted tiddlers can publish actions. No widget source comes from the page.
const intro = { title: 'Calendar/Instructions', tags: [tag.Describe], text: 'Calendar handbook edition 1.' };
const add = {
  title: 'Calendar/Add', tags: [tag.Actions], description: 'Create the 08:00 event. Pass its caption.',
  text: '<$action-setfield $tiddler="Event/0800" tags="Event" caption=<<caption>> time="08:00"/>',
};
const list = {
  title: 'Calendar/List', tags: [tag.DataSource], description: 'List calendar events.',
  filter: '[tag[Event]sort[title]]',
};
const instance = await bootWiki({ tiddlers: [intro, add, list] });

// One node, one conversation, two short turns. Production hosts supply durable storage.
function createStorage() {
  const events = new Map();
  const messages = [];
  let meta;
  return {
    async getAgentDefinition(id) { return id === definition.id ? definition : null; },
    async getConversationMeta(id) { return id === conversationId ? meta ?? null : null; },
    async getRetainedCompactionControls() { return { items: [], hasMore: false, invalidated: false }; },
    async getCompactionCandidatePage(id, { afterCoveredVersion }) {
      assert.equal(id, conversationId);
      assert.ok(messages.length <= 20);
      return {
        messages: [], nextCoveredVersion: afterCoveredVersion, hasMore: false,
        newlyCoveredMessageCountByOrigin: {}, newlyCoveredUserTurnCountByOrigin: {},
      };
    },
    async appendLocalEvent(draft) {
      assert.equal(draft.conversationId, conversationId);
      const existing = events.get(draft.eventId);
      const clock = existing?.lamportClock ?? events.size + 1;
      const event = normalizeCanonicalConversationEvent({ ...draft, originSequence: clock, lamportClock: clock });
      if (existing) {
        assert.deepEqual(event, existing);
        return existing;
      }
      if (event.kind === 'metadataPatch') {
        meta = {
          conversationId, originNodeId: event.originNodeId, messageCount: 0,
          lastMessagePreview: '', lastMessageTimestamp: event.timestamp, ...meta, ...event.patch,
        };
      } else {
        assert.equal(event.kind, 'message');
        const message = conversationEventToMessage(event);
        messages.push(message);
        meta.messageCount++;
        meta.lastMessagePreview = message.content;
        meta.lastMessageTimestamp = message.timestamp;
      }
      meta.originClock = clock;
      events.set(event.eventId, event);
      return event;
    },
    async getMessagePage(id, options) {
      assert.equal(id, conversationId);
      return buildConversationMessagePage(messages, id, options, String(events.size));
    },
    async getFullContentMessagePage(id, options) {
      assert.equal(id, conversationId);
      return buildConversationFullContentMessagePage(messages, id, options, String(events.size));
    },
    async getMessageById(id, messageId) {
      return id === conversationId ? messages.find(m => m.messageId === messageId) ?? null : null;
    },
  };
}

// This is the model's single native tool call. The script looks up titles, never sends
// a filter or action body, and returns only a small summary to the next model request.
function calendarScript(write) {
  return `export default async ({ tools }) => {
    const hits = await tools.search('wiki');
    const { name } = hits.find(hit => hit.name === 'wiki_plugin_guide');
    const { parameters, description } = await tools.describe(name);
    if (!parameters.properties.operation.enum.includes('search')) throw Error('Missing search schema');
    const edition = description.match(/edition ([0-9]+)/)[1];
    const read = value => typeof value === 'string' ? JSON.parse(value) : value;
    const { items } = read(await tools.call('wiki_plugin_guide', { operation: 'search', query: 'Calendar/' }));
    if (${write}) {
      const action = items.find(item => item.role === 'Actions');
      const receipt = read(await tools.call('wiki_run_action', { title: action.title, variables: { caption: 'Breakfast' } }));
      if (!receipt.invoked) throw Error('Action was not invoked');
    }
    const query = items.find(item => item.role === 'DataSource');
    const page = read(await tools.call('wiki_run_query', { title: query.title }));
    return { edition, events: page.items };
  }`;
}

const prompts = ['Schedule Breakfast at 08:00.', 'How many events are on the calendar now?'];
const answers = ['Breakfast is scheduled for 08:00.', 'There is 1 event.'];
const requests = [];
let providerError;
const provider = {
  name: 'offline',
  async *chat({ messages, tools, toolChoice }) {
    const index = requests.length;
    const turn = Math.floor(index / 2);
    const toolCallId = `calendar-${turn}`;
    requests.push(structuredClone({ messages, tools, toolChoice }));
    try {
      assert.ok(index < 4, 'Unexpected extra model request');
      assert.deepEqual(tools.map(tool => tool.name), ['runToolScript']);
      const last = messages.at(-1);
      if (index % 2 === 0) {
        assert.equal(last.role, 'user');
        yield { type: 'tool-call', toolCallId, toolName: 'runToolScript', input: { source: calendarScript(turn === 0) } };
        yield { type: 'finish', finishReason: 'tool-calls' };
        return;
      }
      assert.equal(last.role, 'tool');
      assert.equal(last.content.length, 1);
      const [result] = last.content;
      assert.equal(result.toolCallId, toolCallId);
      assert.equal(result.toolName, 'runToolScript');
      assert.equal(result.output.type, 'json');
      const report = result.output.value;
      assert.deepEqual(report, { edition: String(turn + 1), events: ['Event/0800'] });
      const text = turn === 0 ? 'Breakfast is scheduled for 08:00.' : `There is ${report.events.length} event.`;
      yield { type: 'text-delta', id: 'answer', text: text.slice(0, 5) };
      yield { type: 'text-delta', id: 'answer', text: text.slice(5) };
      yield { type: 'finish', finishReason: 'stop' };
    } catch (error) {
      providerError = error; // Keep assertion diagnostics in this Node test, never on the wire.
      throw error;
    }
  },
};

const modelProviderRegistry = new ProviderRegistry();
modelProviderRegistry.register({ kind: 'host', ownerId: 'demo' }, provider, {
  models: [{ modelId: 'calendar', wireModelId: 'offline-calendar', apiMode: 'chat-completions' }],
});
const storage = createStorage();
const runtime = createMemeLoopRuntime({
  localNodeId: 'demo-node', storage, modelProviderRegistry,
  defaultModelConfig: { providerId: provider.name, modelId: 'calendar' },
  tools: { listTools: () => [], getTool: () => undefined },
  ...createWikiHost({ instance, workspaceId: 'test', access: 'trusted', allowConversation: id => id === conversationId }),
}, { allowEphemeralRunState: true });

// The embedding host owns the route, credential and conversation mapping. In an HTTP
// host replace this in-process fetch with normal same-origin session authentication.
const endpoint = 'https://wiki.example/session';
const credential = `Bearer ${randomUUID()}`;
const handle = createSessionBridgeHandler({
  runtime,
  authorize: request => request.url === endpoint && request.headers.get('authorization') === credential
    ? { conversationId, requestPeerId: 'demo-owner' }
    : null,
});
const client = createSessionBridgeClient({
  endpoint,
  fetch(url, init) {
    const request = new Request(url, init);
    assert.equal(request.url, endpoint);
    request.headers.set('origin', new URL(endpoint).origin);
    request.headers.set('authorization', credential);
    return handle(request);
  },
});

// The page receives a run reference, status changes and plain answer text, never tool events.
async function ask(requestId, message) {
  const options = { signal: AbortSignal.timeout(15_000) };
  const run = await client.send({ requestId, message }, options);
  let answer = '';
  let state;
  for await (const event of client.watch(run, options)) {
    if (event.type === 'status') state = event.state;
    else if (event.type === 'notice') assert.fail(`Incomplete reply: ${event.reason}`);
    else {
      assert.equal(event.type, 'text');
      answer += event.text;
    }
  }
  const status = await client.status(run, options);
  assert.equal(status.state, state);
  return { state, answer };
}

try {
  await runtime.createAgent({ conversationId, definitionId: definition.id });
  assert.equal(instance.wiki.getTiddler('Event/0800'), undefined);
  for (const [turn, prompt] of prompts.entries()) {
    if (turn === 1) instance.wiki.addTiddler({ ...intro, text: 'Calendar handbook edition 2.' });
    const result = await ask(`turn-${turn}`, prompt);
    if (providerError) throw providerError;
    assert.deepEqual(result, { state: 'completed', answer: answers[turn] });
    assert.equal(requests.length, 2 * (turn + 1));
    const event = instance.wiki.getTiddler('Event/0800');
    assert.equal(event.fields.caption, 'Breakfast');
    assert.equal(event.fields.time, '08:00');
    assert.deepEqual(Array.from(instance.wiki.filterTiddlers(list.filter)), ['Event/0800']);
    console.log(result.answer);
  }

  // Changing Describe must not invalidate the cacheable prompt or advertised schemas.
  const first = requests[0];
  for (const [index, request] of requests.entries()) {
    assert.deepEqual(request.tools, first.tools);
    assert.deepEqual(request.toolChoice, first.toolChoice);
    const previous = requests[index - 1];
    if (previous) assert.deepEqual(request.messages.slice(0, previous.messages.length), previous.messages);
    assert.doesNotMatch(JSON.stringify(request), /Calendar handbook|Calendar\/Instructions|Calendar\/Add|Calendar\/List/);
    for (const message of request.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type === 'tool-call' || part.type === 'tool-result') assert.equal(part.toolName, 'runToolScript');
      }
    }
  }

  // The backend, in contrast, keeps every nested call and receipt for auditing.
  const page = await storage.getFullContentMessagePage(conversationId, { limit: 32, maxBytes: 128 * 1024 });
  const results = page.items.flatMap(message => message.parts).filter(part => part.type === 'tool-result');
  assert.ok(results.every(part => !part.isError));
  assert.deepEqual(results.map(part => [part.toolName, part.parentCallId]), [
    ['wiki_plugin_guide', 'calendar-0'], ['wiki_run_action', 'calendar-0'], ['wiki_run_query', 'calendar-0'], ['runToolScript', undefined],
    ['wiki_plugin_guide', 'calendar-1'], ['wiki_run_query', 'calendar-1'], ['runToolScript', undefined],
  ]);
  console.log(`OK: ${requests.length} model requests, ${results.length} successful tool results, stable prompt prefix`);
} finally {
  await runtime.dispose();
}
