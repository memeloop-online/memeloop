# MemeLoop

MemeLoop is a TypeScript runtime for embedding agents in your app. Run JavaScript workflows without a model, or let a model call your tools, stream a reply and continue a saved conversation. Your app chooses the provider, stores the conversation and decides which operations to allow.

[Guide](https://memeloop-online.github.io/memeloop/en/) · [中文指南](https://memeloop-online.github.io/memeloop/) · [Adapters](https://memeloop-online.github.io/memeloop/en/adapters) · [Package reference](https://memeloop-online.github.io/memeloop/en/reference) · [Developer guides](https://memeloop-online.github.io/memeloop/en/developer) · [TypeScript API](https://memeloop-online.github.io/memeloop/api/index.html) · [npm](https://www.npmjs.com/package/memeloop)

Versions below target this checkout, not a registry release guarantee. Use matching local packages if a version is not published.

## Run an embedded agent offline

The [inventory assistant](website/examples/embed.mjs) asks a host tool how many units of A1 remain. The runtime sends the result back to a scripted model, streams the answer, then cancels a follow-up in the same conversation. It uses the public `memeloop` package and needs no API key.

[![Embedded agent demo in the MemeLoop documentation](website/screenshots/embedded-agent.png)](https://memeloop-online.github.io/memeloop/en/embed)

Follow the [embedding tutorial](website/i18n/en/docusaurus-plugin-content-docs/current/embed.md) or [中文教程](website/docs/embed.md) to run the example with the matching SDK, check the output and connect a real provider. This example deliberately uses native tool calls.

## Run a script without a model

When you know the steps, run `npm install memeloop@0.11.0`, save this as `total.mjs` and run `node total.mjs`:

```js
import { runScript } from "memeloop/scripts";

const total = await runScript({
  input: [2, 3, 5],
  script: `export default ({ input }) => input.reduce((sum, n) => sum + n, 0)`,
  signal: AbortSignal.timeout(5000),
});
console.log(total); // 10
```

Pass `tools: { list, call }` to expose host operations. The host's `ScriptTools.list()` supplies authorized definitions; `call(name, args, signal)` validates the request and forwards cancellation to the operation. Inside the script, use `await tools.tree()` for groups and counts, `await tools.tree(root)` or `(await tools.search(query)).items` for short summaries, or `await tools.call(name, args)` directly for a known tool. Self-contained module source runs in a disposable worker. An imported function runs on the caller’s thread and must check `signal` itself. A worker is not a security sandbox.

**Breaking change:** `tools.search` now always returns a JSON object `{ items, total, nextOffset?, missed, missedByLanguage }`, not an array. Use `(await tools.search(query)).items` before `find` or `map`.

## Customize a Persona

Start with `getBuiltinPersona('memeloop:general-assistant')`. A [Persona](docs/WORKFLOWS.md) selects one MJS module with `workflow` and supplies prompt trees and settings in `contributions`. Edit the tree to change what the assistant says, or the module to change what it does next. The host can add `toolPolicy` and conversation-specific `workflowInputs` to the same definition without sharing them with the preset.

In a conversation, the default workflow can expose `run-tool-script` to the model. Its script calls authorized tools such as `agent-delegate` to delegate independent work or `artifact-submit` to deliver a file. On a background-capable host, pass selected task IDs to `background-task-on-finish` to resume once they finish. See [Workflows, subagents and artifacts](website/i18n/en/docusaurus-plugin-content-docs/current/workflows.md) · [工作流、子代理与制品](website/docs/workflows.md) for examples, host requirements and sync behavior.

## Repository

| Package                                          | Use it for                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------ |
| [memeloop](packages/memeloop)                    | Workflows, scripts, provider routing and conversation storage interfaces |
| [@memeloop/ai-sdk](packages/memeloop-ai-sdk)     | Vendor models and account factories (0.2.0)                             |
| [@memeloop/mcp](packages/memeloop-mcp)           | MCP client tools for hosts (0.1.0)                                     |
| [@memeloop/acp](packages/memeloop-acp)           | ACP client and agent over stdio (0.1.0)                                 |
| [@memeloop/tiddlywiki](packages/memeloop-tiddlywiki) | Live Wiki integration (0.5.0)                                        |
| [memeloop-cli](packages/memeloop-cli)            | Running a Node.js 24+ host from the command line (0.10.0)                            |
| [@memeloop/react-ui](packages/memeloop-react-ui) | React and React Native chat and agent controls                           |
| [@memeloop/protocol](packages/memeloop-protocol) | Portable orchestration clients                                           |
| [@memeloop/libp2p](packages/memeloop-libp2p)     | Optional device networking and pairing                                   |

For local development, use Node.js 24 and the pnpm version pinned in [package.json](package.json). Run `pnpm install --frozen-lockfile`, `pnpm run build` and `pnpm run test:unit` from the repository root. See [website/README.md](website/README.md) to preview the guides and generate the API reference.

## Project and license

[linonetwo](https://github.com/linonetwo) started MemeLoop to bring agent workflows into host applications. The JavaScript packages are MIT-licensed. The embedded models.dev catalog retains its [third-party copyright and license notice](packages/memeloop/THIRD_PARTY_NOTICES.md).
