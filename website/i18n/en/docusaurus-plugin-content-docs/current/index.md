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

Pass `tools: { list, call }` to expose operations. `list()` returns tool names, descriptions, and parameter definitions. `call(name, args, signal)` performs the operation and forwards cancellation to the underlying task.

## Delegate in parallel within a conversation

When an agent calls `runToolScript`, pass this module as the `source` argument. `tools.list()` returns the tools exposed to the script in the current session. Use a `definitionId` installed by the host.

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
