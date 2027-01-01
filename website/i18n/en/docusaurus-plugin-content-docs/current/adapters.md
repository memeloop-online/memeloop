---
title: Model providers and ACP agents
---

Versions here target the repository checkout. If a version is missing from your registry, use the matching local package.

Use `memeloop@0.11.0` for the runtime. For vendor accounts add `@memeloop/ai-sdk@0.2.0`. For agent sessions use `@memeloop/acp@0.1.0` or `memeloop-cli@0.10.0` on Node.js 24+.

## Custom or built-in model?

A custom provider only needs the `memeloop` core. Implement `{ name, chat(request) }` directly. Import the `ILLMProvider` type and the optional HTTP helper `createFetchLLMProvider` from `memeloop/llm-providers`. Supply your own `encode` and `decode` to the helper.

For built-in vendors and account routing, use a matching `@memeloop/ai-sdk` package alongside core. Remove legacy `memeloop/mobile/providers` imports.

| Previous import or usage | New import |
| --- | --- |
| `memeloop/llm-providers` → `createLLMProviderFromAccount`, `createLLMProviderFromAccountRoute`, `LLMProviderId` | `@memeloop/ai-sdk` |
| `memeloop` / `memeloop/mobile/providers` → `resolveFetchLLMCallSettings` | `@memeloop/ai-sdk` |
| `memeloop` / `memeloop/mobile/providers` → `createFetchLLMProvider` (`createModel`), `FetchLLMProviderConfig` | `createAiSdkProvider` (`AiSdkProviderConfig`) · `@memeloop/ai-sdk/provider` |

For a working account example, [replace the local inventory provider](./embed.md). The core HTTP helper does not accept `createModel`.

## Connect an agent over ACP

ACP transports sessions, not model requests. With an ACP-enabled CLI, start the local stdio service in a trusted workspace. Connect only trusted clients. The server can resume only stored ACP conversations.

In a Node host, import `connectAgent` or `createAcpDelegate` from `@memeloop/acp/client` to call an agent. Import `serveAgent` from `@memeloop/acp/agent` to expose a host. The CLI server command is:

```sh
memeloop acp
```

To call Codex instead, install `@agentclientprotocol/codex-acp@2.18.0` separately in the invoking project or next to the CLI. In another terminal, run the first command, then replace `SESSION_ID` in the second with the session ID from the NDJSON output.

```sh
memeloop acp run --agent codex --prompt "Explain this workspace" --json
memeloop acp run --agent codex --resume SESSION_ID --prompt "Summarize"
```

`acp run --json` writes one JSON object per line: `sessionId`, session notifications and the final result with `stopReason`. `--agent codex` starts the separate `codex-acp` adapter, not `codex app-server`. For other ACP executables use `--agent PATH` and repeat `--arg` for each argument.

The CLI denies permission requests by default. This is not a sandbox: the agent can still use its own account and tools and incur costs.

## Bind host tools

These APIs are in the workspace source, pending release. `mcpServers` never starts servers automatically. The host approves the executable, arguments and absolute workspace `cwd`, binds the session and enforces permissions. Discovery does not register tools. Review the server and schema before mapping only `lookup` to a local ID.

```js
import { connectStdio } from "@memeloop/mcp/node";
import { createMcpToolSource } from "@memeloop/mcp";
import { ToolRegistry } from "memeloop-cli/runtime";

async function withCatalog(source, signal, run) {
  const tools = await source.listTools({ signal });
  const lookup = tools.find(t => t.name === "lookup");
  if (!lookup) throw new Error("Missing lookup");

  const name = "catalog-lookup";
  const registry = new ToolRegistry({ allowlist: [name], blocklist: [] });
  const remove = registry.registerOwnedTool({
    name, description: "Look up a catalog entry",
    parameters: lookup.parameters, effect: lookup.effect,
    execute: (input, ctx) => lookup.execute(input, { signal: ctx?.signal ?? signal }),
  });
  try {
    registry.setToolScriptAccess(name, false);
    return await run(registry, signal);
  } finally {
    remove();
  }
}

export async function withServer({ command, args, cwd }, signal, run) {
  signal.throwIfAborted();
  const source = await connectStdio({ command, args, cwd });
  try {
    return await withCatalog(source, signal, run);
  } finally {
    await source.dispose();
  }
}

export function withClient(client, signal, run) {
  return withCatalog(createMcpToolSource({ client }), signal, run);
}
```

Pass an `AbortSignal` and a host callback `run(registry, signal)` that waits for all calls to finish. Abort the controller to cancel discovery or execution; a per-call signal takes precedence. `withServer` owns the connection. `withClient` borrows an already connected client; its owner closes it.

Permissions use local IDs. `allowlist: undefined` adds no restriction; `allowlist: []` denies all. `blocklist` always wins. Only enable `setToolScriptAccess(name, true)` after separate review; it cannot override a denial.

The example permits direct host calls only. To use `tools.call("catalog-lookup", input)` from the default workflow, also allow `run-tool-script`. Reapprove script access after replacing a tool. When using the default registry, `createNodeRuntime` also accepts `registry.registerTool(descriptor)` in its `configureTools` callback to install the description, parameters and implementation together.

`tools.call("tiddler-read", { title: "Progress" })` reads the default Wiki. Passing `{ workspaceId: "notes", title: "Progress" }` reads `notes` without changing the default for later calls. Use `tools.call("wiki-list", {})` to discover IDs. CLI `read` and `trusted` control operations, not selection.

Use `single` only for applications that expose just one project. Bind `readAuthorizedTitle` to that project. The tool then neither advertises nor accepts `workspaceId`. Choosing a default Wiki does not require this option.

```js
import { createWikiTools } from "@memeloop/tiddlywiki";

export function wikiReaders(readAuthorizedTitle) {
  return createWikiTools({
    workspaceSelection: "single",
    handlers: { "tiddler-read": ({ title }) => readAuthorizedTitle(title) },
  });
}
```

## Discover a project from a new conversation

Start with `await tools.devices()` in `run-tool-script`. The device marked `local: true` runs this workflow; it may not be the computer displaying the conversation. Choose a returned `nodeId` to address that device directly:

```js
export default async ({ tools }) => {
  const devices = await tools.devices();
  const target = devices.find(device => device.displayName === "Build Mac");
  if (!target) return devices;
  const host = tools.on(target.nodeId);
  const [folders, wikis] = await Promise.all([
    host.call("folder-list", {}),
    host.call("wiki-list", {}),
  ]);
  return { folders, wikis };
};
```

Omit `path` in `folder-list` to start at the working directory. Pass `parent` as `path` to go up and `nextOffset` as `offset` to page. `wiki-list` lists Wikis; `tiddler-list` lists notes inside a Wiki. Inspect the target with `host.tree()`, `host.search()` and `host.describe()`. A lost connection never reroutes a command to another machine.

Use `await tools.call("conversation-get", {})` to inspect selections and device defaults on the executor. An attached reference is only a hint. To keep a project selected, use `await tools.call("conversation-update", { folder, wiki: workspaceId })` with the device's folder and Wiki ID. To create a Wiki explicitly, call `wiki-create` with `{ folder }` and bind the returned `workspaceId`. Omitted fields stay unchanged; `null` restores the device default. `cwd` on a command and `workspaceId` on a tiddler call override the selection for that call only.

## Connect a live Wiki

In the bound primary Wiki, tag a strict JSON declaration with `$:/tags/AI/Provider`. Follow the [Wiki route and account binding example](./wiki.md) for the plugin, ID and endpoint. Here is one item in `models`:

```json
{"modelId":"notes","wireModelId":"team-notes-v1","apiMode":"chat-completions","limit":{"context":8192}}
```

`modelId` names the local choice, `wireModelId` identifies the upstream model, `apiMode` can also be `responses`, and `limit.context` gives the context window in tokens.

Optional `ai-entry` is a tiddler field, not a JSON property. Set it to the full title of a JavaScript module with `module-type: ai-provider`. This requires `access: 'trusted'` and separate owner approval for the current revision. Restart the Wiki service and renew approval after module changes.

Credentials stay with the model owner, never in the Wiki or on the executor. Reapprove changed routes. Forwarding requires a running, uncancelled turn in the authorized conversation.

[Embedded hosts](./embed.md#wiki-host) read live declarations with `host.providers.list()` and check account and conversation access with `resolve(selection, authorize)`. Call `host.providers.dispose()` when the workspace closes.

[Package reference](./reference.md) · [Developer guides](./developer/overview.md)
