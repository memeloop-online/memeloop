---
slug: /
title: MemeLoop guide
---

To delegate work and deliver files, start with [workflows, subagents and artifacts](./workflows.md). To customize chat in TidGi, try the [Wiki picnic board](./wiki.md). To connect a model, store a conversation and implement Stop in your own application, run the [offline inventory assistant](./embed.md).

Versions here target the repository checkout. If a version is missing from your registry, use the matching local package.

## Run a standalone script

When you know the steps, you don't need a model request. Run `npm install memeloop@0.10.0`, save the following as `total.mjs` and run `node total.mjs`:

```js
import { runScript } from 'memeloop/scripts';

const stop = new AbortController();
const total = await runScript({
  input: [2, 3, 5],
  script: `export default ({ input }) => input.reduce((sum, n) => sum + n, 0)`,
  signal: stop.signal,
});
console.log(total); // 10
```

The host can pass `tools: { list, call }`. The host's `ScriptTools.list()` synchronously lists authorized tools. `call(name, args, signal)` validates arguments and permissions and forwards cancellation to the operation. Inside the script, use `await tools.tree()` for groups and counts or `await tools.tree(root)` and `(await tools.search(query)).items` for [tool summaries](./workflows.md). If you know the name and arguments, use `await tools.call(name, args)` directly. The caller receives the script's return value. Calculation alone uses no model requests; delegation and image generation may still incur charges.

Call `stop.abort()` when the user clicks Stop. Self-contained source runs in a disposable Worker that can interrupt synchronous loops. An imported function runs on the calling thread and must check `signal` cooperatively. Workers are not security sandboxes.

## Developer reference

[Adapters](./adapters.md) · [Package reference](./reference.md) · [Developer guides](./developer/overview.md)

The [TypeScript API](pathname:///api/index.html) comes from package entry points. `scripts` maps to [`memeloop/scripts`](pathname:///api/functions/scripts.runScript.html), `loop-api` to `memeloop/loop-api` and `index` to `memeloop`. See the [host integration contract](https://github.com/memeloop-online/memeloop/blob/master/docs/HOST_INTEGRATION.md) for runtime and storage ownership.
