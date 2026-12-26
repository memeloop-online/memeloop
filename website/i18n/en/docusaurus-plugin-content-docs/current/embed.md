---
title: Embed an agent in your app
---

Add an inventory assistant to a product page. When someone asks “How many A1 are left?”, the model asks to call `lookupStock`. Your app finds seven units, and the model streams an answer based on that result. Then ask a follow-up in the same conversation and simulate pressing Stop as soon as the first piece of text arrives.

## 1. Run it locally

Use Node.js 24 or later and the SDK from the same checkout as the example. The npm release may not yet support this Persona format. [Build the workspace](https://github.com/memeloop-online/memeloop#repository), then copy [`website/examples/embed.mjs`](https://github.com/memeloop-online/memeloop/blob/master/website/examples/embed.mjs) into an empty directory. In that directory, run the following with the path to your built package:

```sh
npm init -y
npm install /path/to/memeloop/packages/memeloop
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

The demo disables `runToolScript` in `toolPolicy.disabledTools` so the [default workflow](./workflows.md) uses native calls. With script discovery active the model only sees `runToolScript`, so the scripted provider cannot request `lookupStock` directly as it does here. If authorized, the script can use `await tools.call('lookupStock', { sku: 'A1' })`.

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

This change sends conversation data and tool results upstream and may incur charges. In the trusted host only, run `npm install @ai-sdk/openai@^4.0.20` and supply `OPENAI_API_KEY` through the host environment or a secret manager. Replace the block from `const route` through the end of the local `provider` definition. Keep the registry and runtime setup:

```js
import { createLLMProviderFromAccount } from 'memeloop/llm-providers';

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

This one-shot example still uses the short-session store. Before opening it to users, replace that store and limit model spending and tool permissions. See the [provider factory](pathname:///api/functions/llm-providers.createLLMProviderFromAccount.html) and [runtime interface](pathname:///api/interfaces/index.MemeLoopRuntime.html) for more options.
