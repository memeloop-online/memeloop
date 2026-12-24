# MemeLoop

MemeLoop is a TypeScript runtime for embedding agents in your app. Run JavaScript workflows without a model, or let a model call your tools, stream a reply and continue a saved conversation. Your app chooses the provider, stores the conversation and decides which operations to allow.

[Developer guide](https://memeloop-online.github.io/memeloop/en/) · [中文指南](https://memeloop-online.github.io/memeloop/) · [TypeScript API](https://memeloop-online.github.io/memeloop/api/index.html) · [npm](https://www.npmjs.com/package/memeloop)

## Run an embedded agent offline

The [inventory assistant](website/examples/embed.mjs) asks a host tool how many units of A1 remain. The runtime sends the result back to a scripted model, streams the answer, then cancels a follow-up in the same conversation. It uses the public `memeloop` package and needs no API key.

With Node.js 24 or later, save [embed.mjs](website/examples/embed.mjs) in an empty directory and run:

```sh
npm init -y
npm install --save-exact memeloop@0.3.29
node embed.mjs
```

```text
A1: 7 left. [completed]
Checking... [cancelled]
OK: 1 tool call, 3 model requests, 1 conversation
```

[![Embedded agent demo in the MemeLoop documentation](website/screenshots/embedded-agent.png)](https://memeloop-online.github.io/memeloop/en/embed)

Follow the [embedding tutorial](https://memeloop-online.github.io/memeloop/en/embed) or [中文教程](https://memeloop-online.github.io/memeloop/embed) to replace the demo’s in-memory store, connect a real provider and wire up streaming and Stop. Keep credentials and tool authorization in a trusted host.

## Run a script without a model

When you already know the steps, use [`runScript`](https://memeloop-online.github.io/memeloop/api/functions/scripts.runScript.html) directly. With the same installation, save this as `total.mjs` and run `node total.mjs`:

```js
import { runScript } from 'memeloop/scripts';

const total = await runScript({
  input: [2, 3, 5],
  script: `export default ({ input }) => input.reduce((sum, n) => sum + n, 0)`,
  signal: AbortSignal.timeout(5000),
});
console.log(total); // 10
```

Pass `tools: { list, call }` to expose host operations. `list()` describes the available tools; `call(name, args, signal)` validates the request and forwards cancellation to the operation. Self-contained module source runs in a disposable worker. An imported function runs on the caller’s thread and must check `signal` itself. A worker is not a security sandbox.

The pinned inventory example uses native tools. In the [current default workflow](packages/memeloop/README.md#choose-a-workflow), script discovery exposes only `runToolScript` to the model. Inside its `source` module, `await tools.list()` and `await tools.search(query)` return summaries. Use `await tools.describe(name)` for the schema or `await tools.call(name, args)` to call a known tool directly. The parent model receives the script’s return value. Tools that call models, such as `spawnAgent`, still incur their own usage.

## Repository

| Package | Use it for |
| --- | --- |
| [memeloop](packages/memeloop) | Agent loops, scripts, provider routing and conversation storage interfaces |
| [memeloop-cli](packages/memeloop-cli) | Running a Node.js host from the command line |
| [@memeloop/react-ui](packages/memeloop-react-ui) | React and React Native chat and agent controls |
| [@memeloop/protocol](packages/memeloop-protocol) | Portable orchestration clients |
| [@memeloop/libp2p](packages/memeloop-libp2p) | Optional device networking and pairing |

For local development, use Node.js 24 and the pnpm version pinned in [package.json](package.json). Run `pnpm install --frozen-lockfile`, `pnpm run build` and `pnpm run test:unit` from the repository root. See [website/README.md](website/README.md) to preview the guides and generate the API reference.

## Project and license

[linonetwo](https://github.com/linonetwo) started MemeLoop to bring agent workflows into host applications. The JavaScript packages are MIT-licensed. The embedded models.dev catalog retains its [third-party copyright and license notice](packages/memeloop/THIRD_PARTY_NOTICES.md).
