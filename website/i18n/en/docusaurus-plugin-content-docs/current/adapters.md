---
title: Model providers and ACP agents
---

Versions here target the repository checkout. If a version is missing from your registry, use the matching local package.

Use `memeloop@0.10.0` for the runtime. For vendor accounts add `@memeloop/ai-sdk@0.1.0`. For agent sessions use `@memeloop/acp@0.1.0` or `memeloop-cli@0.9.0` on Node.js 24+.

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
