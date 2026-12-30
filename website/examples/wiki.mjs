// Node 24+, with memeloop, @memeloop/tiddlywiki and tiddlywiki installed: node wiki.mjs
// Use a matching MemeLoop SDK with tools.tree and paged tools.search and parameterized Wiki queries.
// In a built checkout, from packages/memeloop-tiddlywiki: node --input-type=module < ../../website/examples/wiki.mjs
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
const plugin = '$:/plugins/example/calendar';
const intro = { title: `${plugin}/Instructions`, tags: [tag.Describe], text: 'Calendar handbook edition 1.' };
const add = {
  title: `${plugin}/Add`, tags: [tag.Actions], description: 'Create the 08:00 event. Pass its caption.',
  parameters: JSON.stringify({ type: 'object', properties: { caption: { type: 'string' } }, required: ['caption'], additionalProperties: false }),
  text: '<$action-setfield $tiddler="Event/0800" tags="Event" caption=<<caption>> time="08:00"/>',
};
const list = {
  title: `${plugin}/List`, tags: [tag.DataSource], description: 'List calendar events by category.',
  parameters: JSON.stringify({ type: 'object', properties: { category: { type: 'string' } }, required: ['category'], additionalProperties: false }),
  filter: '[tag<category>sort[title]]',
};
// Breakfast will bring the calendar to 32 events: two default pages (25 + 7).
const seed = Array.from({ length: 31 }, (_, i) => ({ title: 'Event/Seed-' + i, tags: ['Event'] }));
const instance = await bootWiki({ tiddlers: [...seed, {
  title: plugin, 'plugin-type': 'plugin', type: 'application/json',
  text: JSON.stringify({ tiddlers: Object.fromEntries([intro, add, list].map(entry => [entry.title, entry])) }),
}] });

// One node, one conversation, two short turns. Production hosts supply durable storage.
// Keep both turns, including nested tool calls and their receipts, in one audit page.
const auditLimit = 32;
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
      assert.ok(messages.length <= auditLimit);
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
    // No need to open a directory first. Use the host's exact IDs, never the display captions.
    let hits;
    if (${write}) {
      const roots = await tools.tree();
      const wiki = roots.find(group => group.root.startsWith('wiki:plugin:') && group.root.endsWith('/calendar'));
      if (!wiki) throw Error('No authorized Wiki tools');
      hits = await tools.tree(wiki.root, { offset: 0, limit: 20 });
    } else {
      hits = (await tools.search('calendar', { offset: 0, limit: 10 })).items;
    }
    const { description } = await tools.describe('wiki-catalog');
    const edition = description.match(/edition ([0-9]+)/)[1];
    const call = async (name, args) => {
      const value = await tools.call(name, args);
      return typeof value === 'string' ? JSON.parse(value) : value;
    };
    if (${write}) {
      const action = hits.find(item => item.source?.type === 'Actions');
      const { parameters } = await tools.describe(action.name);
      if (!parameters.properties.caption) throw Error('Missing caption schema');
      const receipt = await call(action.name, { caption: 'Breakfast' });
      if (!receipt.invoked) throw Error('Action was not invoked');
    }
    const query = hits.find(item => item.source?.type === 'DataSource');
    const args = { category: 'Event' };
    const first = await call(query.name, { ...args, offset: 0 });
    if (first.total !== 32 || first.items.length !== 25 || first.nextOffset !== 25) throw Error('Unexpected first page');
    const last = await call(query.name, { ...args, offset: first.nextOffset });
    if (last.items.length !== 7 || last.nextOffset != null) throw Error('Unexpected last page');
    const events = [...first.items, ...last.items];
    if (!events.includes('Event/0800')) throw Error('Breakfast not found');
    return { edition, count: new Set(events).size };
  }`;
}

const prompts = ['Schedule Breakfast at 08:00.', 'How many events are on the calendar now?'];
const answers = ['Breakfast is scheduled for 08:00.', 'There are 32 events.'];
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
      assert.deepEqual(tools.map(tool => tool.name), ['run-tool-script']);
      const last = messages.at(-1);
      if (index % 2 === 0) {
        assert.equal(last.role, 'user');
        yield { type: 'tool-call', toolCallId, toolName: 'run-tool-script', input: { source: calendarScript(turn === 0) } };
        yield { type: 'finish', finishReason: 'tool-calls' };
        return;
      }
      assert.equal(last.role, 'tool');
      assert.equal(last.content.length, 1);
      const [result] = last.content;
      assert.equal(result.toolCallId, toolCallId);
      assert.equal(result.toolName, 'run-tool-script');
      assert.equal(result.output.type, 'json');
      const report = result.output.value;
      assert.deepEqual(report, { edition: String(turn + 1), count: 32 });
      const text = turn === 0 ? 'Breakfast is scheduled for 08:00.' : `There are ${report.count} events.`;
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
    assert.equal(instance.wiki.filterTiddlers('[tag[Event]]').length, 32);
    console.log(result.answer);
  }

  // Changing Describe must not invalidate the cacheable prompt or advertised schemas.
  const first = requests[0];
  for (const [index, request] of requests.entries()) {
    assert.deepEqual(request.tools, first.tools);
    assert.deepEqual(request.toolChoice, first.toolChoice);
    const previous = requests[index - 1];
    if (previous) assert.deepEqual(request.messages.slice(0, previous.messages.length), previous.messages);
    assert.doesNotMatch(JSON.stringify(request), /Calendar handbook|\$:\/plugins\/example\/calendar/);
    for (const message of request.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type === 'tool-call' || part.type === 'tool-result') assert.equal(part.toolName, 'run-tool-script');
      }
    }
  }

  // The backend, in contrast, keeps every nested call and receipt for auditing.
  const page = await storage.getFullContentMessagePage(conversationId, { limit: auditLimit, maxBytes: 128 * 1024 });
  assert.equal(page.reset, false);
  assert.equal(page.hasMoreBefore, false);
  assert.equal(page.hasMoreAfter, false);
  const results = page.items.flatMap(message => message.parts).filter(part => part.type === 'tool-result');
  assert.ok(results.every(part => !part.isError));
  const expected = prompts.flatMap((_, turn) => [
    ...[...(turn === 0 ? [`wiki:action:${add.title}`] : []), `wiki:query:${list.title}`, `wiki:query:${list.title}`].map(name => [name, `calendar-${turn}`]),
    ['run-tool-script', undefined],
  ]);
  assert.deepEqual(results.map(part => [part.toolName, part.parentCallId]), expected);
  console.log(`OK: ${requests.length} model requests, ${results.length} successful tool results, stable prompt prefix`);
} finally {
  await runtime.dispose();
}
