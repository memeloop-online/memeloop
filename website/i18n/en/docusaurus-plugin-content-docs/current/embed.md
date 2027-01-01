---
title: Embed an agent in your app
---

Add an inventory assistant to a product page. When someone asks “How many A1 are left?”, the model asks to call `lookupStock`. Your app finds seven units, and the model streams an answer based on that result. Then ask a follow-up in the same conversation and simulate pressing Stop as soon as the first piece of text arrives.

If your app already runs TiddlyWiki, or you want to boot a real in-memory Wiki in Node, skip to [Embed TiddlyWiki](#wiki-host).

[Adapters](./adapters.md) · [Package reference](./reference.md) · [Developer guides](./developer/overview.md)

Versions here target the repository checkout. If a version is missing from your registry, use the matching local package.

## 1. Run it locally

Use Node.js 24 or later. Copy [`website/examples/embed.mjs`](https://github.com/memeloop-online/memeloop/blob/master/website/examples/embed.mjs) into an empty directory. In that directory run:

```sh
npm init -y
npm install memeloop@0.11.0
node embed.mjs
```

Once dependencies are installed, the app runs offline without a key. It uses the real MemeLoop runtime, in-memory storage and a scripted local model provider. Expect:

```text
A1: 7 left. [completed]
Checking... [cancelled]
OK: 1 tool call, 3 model requests, 1 conversation
```

The three requests select a tool, answer from its result, then handle the follow-up. Try changing the tool’s return value from `'7'` to `'8'`. The assertion on the second request will fail because it checks what the model actually received. The snippets below explain the file; you only need to paste code where a replacement is indicated.

## 2. Choose the model and expose one tool

`persona.workflow` selects the default MJS. `persona.contributions.prompts` holds the inventory assistant’s system node. The host spreads the Persona into `definition` and adds `toolPolicy`. `storage.getAgentDefinition(id)` returns this definition by ID. The host binds the model when it creates the runtime:

```js
const route = { modelId: 'stock', wireModelId: 'local-stock-v1', apiMode: 'chat-completions' };
const modelProviderRegistry = new ProviderRegistry();
modelProviderRegistry.register({ kind: 'host', ownerId: 'shop' }, provider, { models: [route] });
const storage = createStorage();
const runtime = createMemeLoopRuntime({
  localNodeId: 'shop-demo', storage, tools, modelProviderRegistry,
  defaultModelConfig: { providerId: provider.name, modelId: route.modelId },
}, { allowEphemeralRunState: true });
```

The assistant has no model override, so it uses `defaultModelConfig`. `providerId` selects the registered provider. `modelId` is your app’s name for the model, `wireModelId` is the name the upstream service accepts, and `apiMode` selects the protocol. Changing a display name alone won’t switch models.

The demo disables `run-tool-script` in `toolPolicy.disabledTools` so the [default workflow](./workflows.md) uses native calls. With script discovery active the model only sees `run-tool-script`, so the scripted provider cannot request `lookupStock` directly as it does here. If authorized, the script can use `await tools.call('lookupStock', { sku: 'A1' })`.

In the native example, three things agree on `lookupStock`: `definition.toolPolicy.allowedTools` selects it, `tools.getToolParameterSchema` describes its input, and `tools.getTool` returns the function your host runs. Follow one round trip:

1. `provider.chat(request)` finds the tool in `request.tools`, emits a structured call and ends this generation with `tool-calls`.

   ```js
   yield { type: 'tool-call', toolCallId: 'stock-1', toolName: 'lookupStock', input: { sku: 'A1' } };
   yield { type: 'finish', finishReason: 'tool-calls' };
   ```

2. The runtime invokes the host function. It accepts exactly one `sku` field with value `A1` and returns `{ result: '7' }`. For a database lookup, scope the query to the signed-in user’s store. Never trust a store ID supplied by the model. A schema doesn’t replace validation or authorization.
3. The runtime calls the model again. The last message has role `tool`; `content[0]` is a `tool-result` with the same `toolCallId`. The example reads the count from `output.value`, emits two `text-delta` parts and finishes with `stop`. The UI never parses tool commands or executes them a second time.

## 3. Keep the conversation across sends

```js
const { conversationId } = await runtime.createAgent({ definitionId: definition.id });
// The example's send helper waits for a terminal update.
const first = await send(conversationId, 'How many A1 are left?', {
  signal: AbortSignal.timeout(5000),
  onText: text => process.stdout.write(text),
});
const page = await storage.getFullContentMessagePage(conversationId, {
  limit: 10, maxBytes: 65536,
});
console.log(first.state, page.items.map(m => m.role));
```

The first send has one `runId` but makes two model requests. The four stored messages are `user → assistant → tool → assistant`. The first assistant message contains the call; the last contains the answer. Reuse `conversationId` for the follow-up. There’s no need to create another agent or paste history into the prompt. The example verifies that the third request includes the previous answer.

`createStorage()` implements only what this single-node, two-turn demo needs. It appends metadata and message events and maintains a clock and paged message view per conversation. Both turns fit in the recent-message window, so compaction queries return empty pages. History and run state disappear when the process exits.

For production, bind each conversation ID to its user and persist a stable `localNodeId`. Implement the full [FullAgentStorage](pathname:///api/interfaces/browser.FullAgentStorage.html) contract and run `assertStorageConformance(storage)` from `memeloop/testing` against an isolated test database. Replace the runtime’s second argument with `{ runStateStore }` backed by a durable [AgentRunStateStore](pathname:///api/interfaces/index.AgentRunStateStore.html). Chat history alone cannot recover run state. For atomic retries, both writes need to share a transaction.

## 4. Connect streaming and Stop to the UI

Keep `runtime` on your Node server or in the desktop main process. The example’s `send` helper turns [runtime updates](pathname:///api/types/index.MemeLoopRuntimeUpdate.html) into a text callback and a final status:

- Call `subscribeToUpdates(conversationId, receive)` before `await runtime.sendMessage({ conversationId, message })`. The handle only acknowledges acceptance. Buffer early updates until the handle arrives, then filter by its `runId`.
- For `agent-step`, append `step.data.text` to a temporary bubble only when `step.type === 'message'` and `step.data.type === 'text-delta'`. Keep raw events, reasoning and tool arguments out of the UI.
- Use a fresh `AbortController` per send. Stop calls `abort()`; the host’s `send` translates that signal into `runtime.cancelRun(handle.runId)`. Custom providers should pass `request.signal` to the underlying request. Cancellation cannot undo completed writes.
- End the subscription on `agent-done`, `agent-error` or `cancelled`. Completion may win a race with Stop, so check `getRunStatus(runId)`. Replace the temporary bubble with the saved final message to avoid duplicating the reply. Remove listeners in `finally` and `await runtime.dispose()` when the host shuts down.

Across a process boundary, the UI sends only the question and a conversation reference. Check ownership on send, subscribe and stop, and allow one active send per conversation. Keep controllers on the host, keyed by user and send ID, and clean up on disconnect. Forward text and status over SSE or narrow IPC methods. Render with `textContent` and show localized errors instead of raw exceptions. For tools that change inventory, require confirmation and guard against duplicate writes before execution.

## 5. Optional: connect a real provider

This change sends conversation data and tool results upstream and may incur charges. In the trusted host only, run `npm install @memeloop/ai-sdk@0.2.0` and supply `OPENAI_API_KEY` through the host environment or a secret manager. Replace the block from `const route` through the end of the local `provider` definition. Keep the registry and runtime setup:

```js
import { createLLMProviderFromAccount } from '@memeloop/ai-sdk';

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error('Missing OPENAI_API_KEY');
const route = { modelId: 'stock', wireModelId: 'gpt-4o-mini', apiMode: 'chat-completions' };
const provider = await createLLMProviderFromAccount({
  providerId: 'shop-openai', providerType: 'openai', models: [route],
}, { apiKey });
```

Choose a tool-capable model available to your account. Pass credentials separately; keep them out of account configuration, prompts, client bundles and logs. Real models can vary the number of calls, chunk boundaries and wording. Replace the entire final `try ... finally` test block with:

```js
try {
  const { conversationId } = await runtime.createAgent({ definitionId: definition.id });
  const status = await send(conversationId, 'Use lookupStock for A1. How many are left?', {
    signal: AbortSignal.timeout(30000),
    onText: text => process.stdout.write(text),
  });
  console.log(status.state);
} finally {
  await runtime.dispose();
}
```

This one-shot example still uses the short-session store. Before opening it to users, replace that store and limit model spending and tool permissions. See the [provider factory](./adapters.md) and [runtime interface](pathname:///api/interfaces/index.MemeLoopRuntime.html) for more options.

## 6. Embed TiddlyWiki {#wiki-host}

### Verify a query and a write in Node

This standalone check needs no model, Desktop or inventory demo. Install the two packages and TW in the directory from step 1. See the [Wiki adapter TypeScript API](pathname:///wiki-api/index.html) for the full interface.

```sh
npm install memeloop@0.11.0 @memeloop/tiddlywiki@0.5.0 tiddlywiki@^5.3.8
```

Save this as `wiki-check.mjs` and run `node wiki-check.mjs`. `bootWiki` preloads ordinary tiddlers before startup. TW itself runs the filter and the action.

```js
import assert from 'node:assert/strict';
import { createWikiHost, createWikiTools } from '@memeloop/tiddlywiki';
import { bootWiki } from '@memeloop/tiddlywiki/node';

const instance = await bootWiki({ tiddlers: [
  { title: 'Picnic/Map', tags: ['Picnic'], status: 'todo', text: 'Draw the map' },
  {
    title: 'Picnic/Done', tags: ['$:/tags/AI/Prompt/DataSource'], language: 'en',
    caption: 'Completed tasks', description: 'List completed picnic task titles.',
    filter: '[tag[Picnic]status[done]]', text: '',
  },
  {
    title: 'Picnic/FinishMap', tags: ['$:/tags/AI/Prompt/Actions'], language: 'en',
    caption: 'Finish the map', description: 'Mark the map done. Set reviewer to a name.',
    text: '<$action-setfield $tiddler="Picnic/Map" status="done" reviewer=<<reviewer>>/>',
  },
] });
const host = createWikiHost({ instance, workspaceId: 'picnic', access: 'trusted' });
const scope = { conversationId: 'demo', runId: 'check' };
const notes = createWikiTools({
  handlers: {
    'tiddler-read': ({ title, workspaceId = 'picnic' }, invocation) => {
      if (invocation?.conversationId !== 'demo' || workspaceId !== 'picnic' || title !== 'Picnic/Map') {
        throw new Error('Not allowed');
      }
      const note = instance.wiki.getTiddler(title);
      return { title, reviewer: note.getFieldString('reviewer', '') };
    },
  },
});
const catalog = [...await host.resolveConversationTools(scope.conversationId, scope.runId), ...notes];
const call = (name, args) => {
  const tool = catalog.find(t => t.name === name);
  assert.ok(tool, `Unavailable: ${name}`);
  return tool.execute(args, scope);
};

const groups = await call('wiki-catalog', {});
const local = groups.items.find(group => group.root === 'local');
assert.ok(local);
const branch = await call('wiki-catalog', local.next);
const data = branch.items.find(entry => entry.role === 'DataSource');
const action = branch.items.find(entry => entry.role === 'Actions');
const details = await call('wiki-catalog', { operation: 'read', root: local.root, title: action.title });
assert.match(details.description, /reviewer/);
const query = { title: data.title, offset: 0, limit: 10 };
assert.equal((await call('wiki-run-query', query)).items.length, 0);
await call('wiki-run-action', { title: action.title, variables: { reviewer: 'Pip' } });
const done = await call('wiki-run-query', query);
assert.equal(done.items.length, 1);
assert.equal(done.items[0], 'Picnic/Map');
assert.equal((await call('tiddler-read', { title: done.items[0] })).reviewer, 'Pip');
console.log(done.items);
```

Expect `[ 'Picnic/Map' ]`. The action receives the named string variable `<<reviewer>>`. Dispatch alone does not prove a write, so the test runs the query again and reads the actual field. This Wiki lives only in memory. For a trusted folder Wiki, use `const instance = await bootWiki({ path: '/path/to/wiki' })` with the directory containing `tiddlywiki.info`. The host owns storage and sync.

### Published entries and ordinary notes {#wiki-tools}

`createWikiHost` discovers tagged contributions. Call `wiki-catalog` with `{}` to list groups, pass `local.next` (here `{ operation: 'browse', root: 'local' }`) to expand one, then read instructions by `title`. To run a query or action, pass the entry ID and its arguments, not `root`, filter text or action code. An empty directory exposes no catalog tool.

`Picnic/Map` is an ordinary note, not a catalog entry. The example uses `createWikiTools({ handlers })` to expose only `tiddler-read` and permits just that card. The factory validates arguments and calls your handlers. The host owns authorization and storage. `createWikiToolSchemas()` returns schemas only. Hosts can also implement `tiddler-search` (keyword by default), `tiddler-list`, `tiddler-put`, `tiddler-patch` and others. Advertise only supported `searchModes` and `listOptions`. Do not enable arbitrary filters on untrusted Wikis. Check `tools.describe` for the current turn's actual parameters.

### Connect a live `$tw` to conversations

If the app already has a booted `$tw`, import only the main entry point. You do not need `bootWiki` or the Node entry point. Here `context` is your existing `WorkflowContext` with models, storage and tools configured. Spread the result of `createWikiHost` into it before creating the runtime:

```js
import { createMemeLoopRuntime } from 'memeloop';
import { createWikiHost } from '@memeloop/tiddlywiki';

export function startWikiRuntime(context, options, $tw, workspaceId) {
  const wiki = createWikiHost({ instance: $tw, workspaceId, access: 'read' });
  return createMemeLoopRuntime({ ...context, ...wiki }, options);
}
```

`resolveConversationTools` supplies conversation tools. `resolveWorkflowHookHandlers` supplies [workflow handlers](./wiki-contributions.md). If your host already defines either resolver, compose them or select one per conversation. Spreading overwrites existing keys. This single-workspace example assumes all conversations may access this Wiki. A multi-user host must check the conversation's workspace binding and stop using the old instance on switch or shutdown. Never let the model choose filesystem paths.

- `read`: browse, search and read visible directory entries. The adapter does not run published filters, actions, JS tools or hooks. This limits the adapter's capabilities; it cannot sandbox code loaded at TW startup.
- `trusted`: use only for a Wiki whose code you trust. Depending on the entries present, this enables native queries and actions, registered `ai-tool` modules and matching `ai-hook` handlers. The workflow still has to declare and invoke the contribution point. Desktop views, `kind: action` and `kind: mjs` require the Desktop host.

Direct `execute` above is a test of tiddlers you created. For model requests, let the runtime dispatch calls under your host's session authorization, tool policy and write approvals. The stock demo in step 2 allows only `lookupStock`; its allowlist and scripted responses are not a Wiki test. In default script mode, [discover the directory tool](./wiki.md#wiki-directory) and read entries on demand. There is no need to put all plugin bodies in the system prompt.

## 7. Connect a web page to the backend Wiki agent {#session-bridge}

Download [wiki.mjs](https://github.com/memeloop-online/memeloop/blob/master/website/examples/wiki.mjs) and run `node wiki.mjs` in the directory from step 6. Real `Request` and `Response` objects exercise a same-origin route in process, offline. The first turn uses `tools.tree()` to find the calendar plugin, creates an event using the action's declared `caption` argument and verifies it with a query. The follow-up finds the same query directly with `(await tools.search('calendar')).items`. The query requires `category` and follows `nextOffset` to read 32 events in two pages (25 + 7). Between turns the test edits a plugin guide. The script sees the new guide while the model request prefix and tool definitions stay unchanged.

Keep `runtime` on the backend and mount `handle` on a same-origin `/api/session` route. Write `authorize` to authenticate each operation and return a server-selected `{ conversationId, requestPeerId }` or `null`. Never accept these IDs from the message.

```js
import { createSessionBridgeHandler } from 'memeloop';
const handle = createSessionBridgeHandler({ runtime, authorize });
```

The page only needs the session client:

```js
import { createSessionBridgeClient } from 'memeloop';
const client = createSessionBridgeClient({ endpoint: '/api/session' });
const run = await client.send({ requestId: crypto.randomUUID(), message: 'What is on my calendar today?' });
for await (const event of client.watch(run)) {
  if (event.type === 'text') output.textContent += event.text;
  else if (event.type === 'notice') showIncompleteReply(event.reason);
  else showState(event.state);
}
```

Supply your own `output`, `showIncompleteReply` and `showState`. Retry a lost acknowledgement with the same `requestId` and message. Use `client.stop(run)` to cancel and `client.status(run)` after a disconnect. Clear the temporary bubble before each `watch`; replay starts at the beginning. A `notice` signals truncated, blocked or unavailable replay. Keep reading for the final state and load the final answer from your authorized message store. The bridge does not expose files, arbitrary tool calls or full history.
