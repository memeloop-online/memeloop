---
slug: /
title: MemeLoop Developer Guide
---

Install MemeLoop to run JavaScript directly or orchestrate tasks in agent conversations using the same tool interface.

```sh
npm install memeloop
```

Start with the [embedded agent walkthrough](./embed.md) to run a complete tool round trip. For TiddlyWiki, [build a programmable Wiki client](./wiki.md) with a picnic board, chat layout, workflow and tools.

| Caller | Entry point | Tools and results |
| --- | --- | --- |
| Application | `runScript({ script, input, tools, signal })` | The host supplies tools and receives the JavaScript return value. |
| Model in a conversation | `runToolScript({ source })` | The runtime supplies session tools, records nested calls, and passes the script's return value to the model. |

Both use the same script executor. A calculation alone costs zero model requests. Tools such as child agents and image generation are metered separately.

## Choose a workflow

In a persona, `loopId` selects the `ctx` API available to the workflow MJS module. `scriptReference` selects the script to run. For example, keep the default workflow but disable image generation for this conversation:

```json
{
  "loopId": "agent-tool-loop",
  "scriptReference": { "kind": "builtin", "id": "builtin:agent-tool-loop/default" },
  "agentFrameworkConfig": {
    "prompts": [{ "id": "system", "role": "system", "text": "Help with research." }],
    "plugins": [],
    "disabledTools": ["generateImage"]
  }
}
```

`agent-tool-loop` provides `ctx.runIteration(state)` for one model/tool iteration. The default MJS module owns the `while` loop: it forwards steps with `yield* ctx.runIteration(state)` and decides whether to continue or stop. To change that policy, keep `loopId` and swap in a compatible script. For child-agent APIs such as `ctx.runAgent()`, use `agent-agent-loop` and a matching script.

## Run a standalone script

Keep the `AbortController` in the caller and invoke `stop.abort()` when the user clicks Stop.

```ts
import { runScript } from 'memeloop/scripts';

const stop = new AbortController();
const total = await runScript({
  input: [2, 3, 5],
  script: `export default ({input}) => input.reduce((sum, n) => sum + n, 0)`,
  signal: stop.signal,
});
console.log(total); // 10
```

Self-contained MJS source runs in a dedicated Worker, so stopping can interrupt synchronous loops. An imported function runs on the calling thread and must respond to `signal` cooperatively. Workers isolate scheduling; consider host permissions when running code.

Pass `tools: { list, call }` to expose operations. On the host, `list()` synchronously returns authorized tool definitions and `call(name, args, signal)` performs the operation and forwards cancellation. Inside the script, use the asynchronous API below.

## Discover tools in a conversation

The default workflow declares `toolDisclosure: 'script'`. When `runToolScript` is enabled and a Worker is available, it is the only native tool the model sees. The model supplies a separate module as `source`. It receives `tools`, not the workflow's `ctx`. For example, check whether the host offers `wikiRead` and inspect its arguments:

```js
export default async ({ tools }) => {
  const matches = await tools.search('wiki');
  const read = matches.find(tool => tool.name === 'wikiRead');
  if (!read) return matches;
  return await tools.describe(read.name);
};
```

All four methods are asynchronous. `await tools.list()` and `await tools.search(query)` return only names and short descriptions. `await tools.describe(name)` returns the full description and any `parameters` supplied by the host. If you know the signature, call `await tools.call('wikiRead', { title: 'Home' })` directly. Use the exact name returned by discovery.

Store actual tool or group IDs in `agentFrameworkConfig.disabledTools`, not display labels. Disabling a group also disables its registered call aliases. Calls are checked even after discovery. In script mode, adding or removing Wiki tools or disabling a child tool changes what scripts can discover and call without rewriting the model request prefix.

For direct model calls, export `export const capabilities = { toolDisclosure: 'native' };` from a custom workflow MJS module. The model receives individual tool schemas, so catalog changes can change the request prefix. The runtime also takes the native path when the script entry point is unavailable.

## Delegate in parallel within a conversation

If the catalog includes `spawnAgent`, pass this module as the `source` argument to `runToolScript`. Use a `definitionId` installed by the host.

```js
export default async ({ tools }) => {
  const tasks = ['Summarize the implementation', 'Review test coverage'];
  const reports = await Promise.all(tasks.map(message =>
    tools.call('spawnAgent', { definitionId: 'memeloop:general-assistant', message })
  ));
  return reports.map(({ summary, conversationRef }) => ({
    summary, conversationId: conversationRef.conversationId
  }));
};
```

`Promise.all` returns results in invocation order. Use `Promise.allSettled` to preserve individual failures. Place calls that depend on previous results after `await`. Core collects the final response of each child. The script receives summaries and conversation references, while the detailed history stays in each child conversation. The parent model sees only the script's return value.

## API reference

See the [TypeScript API index](pathname:///api/index.html) and the [`runScript` signature](pathname:///api/functions/scripts.runScript.html). The modules come from the TypeScript entry points used for release: `scripts` maps to `memeloop/scripts`, `loop-api` to `memeloop/loop-api`, and `index` to `memeloop`.
