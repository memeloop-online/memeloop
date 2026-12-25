# Plugins

Use a runtime plugin to add trusted executable capabilities to a host. Use a prompt plugin to configure a registered handler for a particular workflow. Neither is a [Wiki contribution point](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki-contributions.md) or a substitute for the [host's session and UI adapters](HOST_INTEGRATION.md).

## Runtime plugins

Runtime plugins execute with the host process's privileges. File discovery is disabled by default in `memeloop-cli`, including ordinary mode. Enabling plugins requires a non-empty allowlist of exact plugin directories; merely entering a repository containing `.memeloop/plugins` never authorizes its code.

Example CLI configuration for a plugin discovered under `MEMELOOP_PLUGINS_DIR=/opt/memeloop/plugins`. The [file loader](../packages/memeloop-cli/src/plugin/filePluginLoader.ts) checks the discovered directory against the allowlist; an allowlist entry alone is not a search path.

```yaml
plugins:
  enabled: true
  allowedPaths:
    - /opt/memeloop/plugins/tiddlywiki-tools
```

Each allowed directory contains `memeloop-plugin.json` and an ESM entry file:

```json
{
  "name": "tiddlywiki-tools",
  "version": "1.0.0",
  "description": "TiddlyWiki runtime tools",
  "minMemeloopVersion": ">=0.4.0",
  "entry": "index.mjs",
  "exports": {
    "tools": ["tiddlywiki.getTiddler"],
    "hooks": ["PreToolUse"]
  }
}
```

The manifest is a strict contract. Unknown fields, invalid semver, control characters, oversized values, and entries escaping the plugin directory are rejected. Every declared export set must exactly match activation: `tools`, `hooks`, `agentProfiles`, `loopDefinitions`, `loopProfiles`, `loopPlugins`, and `modelProviders`.

```javascript
export default {
  name: "tiddlywiki-tools",
  activate(api) {
    api.registerTool("tiddlywiki.getTiddler", async ({ title }) => {
      // Call a host-owned, permission-scoped adapter here.
      return { result: await wiki.getTiddler(title) };
    });
    api.registerHook(
      "PreToolUse",
      async (_context, data) => ({
        allowed: data.toolId !== "tiddlywiki.deleteTiddler",
        reason: "Deletion is not available to this plugin",
      }),
      "protect-delete",
    );

    return async () => {
      await wiki.close();
    };
  },
};
```

Activation is atomic: conflicts, export drift, timeouts, or activation errors roll back registrations. On unload, the loader first closes the plugin to new tool requests, drains calls that already started, bounds asynchronous cleanup, and removes the plugin's tools, schemas, and hooks even when another disposer fails. The default activation, drain, and cleanup budgets are 10 seconds and can be configured on `PluginLoader`. Loader errors are surfaced through the host's `onError`/logger rather than silently ignored.

Executable extension registrations are runtime-owned and disappear on unload. Durable `AgentDefinition` records are deliberately not a plugin export: definitions are user data owned by storage and must not be deleted merely because executable plugin code unloads. A plugin may instead contribute an unloadable `AgentProfile` with `registerAgentProfile`.

Programmatic hosts should create one `PluginLoader` and `PluginRegistryManager` per runtime, inject the host's permission-aware registries through `apiOptions`, and call `await loader.unloadAllPlugins()` during shutdown. There is no process-global plugin loader or registration manager.

`WorkflowContext.tools` belongs to the host. Core neither clones nor disposes it. Give each runtime its own mutable registry or narrow facade. You can share immutable implementations, but sharing a registration map would let unloading one plugin affect another runtime.

For TiddlyWiki/Electron integrations, keep wiki IPC, storage, permission, and lifecycle ownership in the host and expose only narrow tool implementations through this API.

## Prompt plugins

Prompt plugin configuration belongs to the host. `toStoredPersona(persona)` starts with an empty `agentFrameworkConfig.plugins` array. Add configuration data there, not to the portable [Persona](WORKFLOWS.md). `id` identifies the instance and `toolId` selects the registered `PromptConcatTool`. Keep user tool exclusions in `agentFrameworkConfig.disabledTools`.

### Host configuration

This stored configuration fragment selects the `contentInjector` registered below. Its `targetPromptId` refers to a node in the main prompt tree.

```json
{
  "agentFrameworkConfig": {
    "prompts": [{ "id": "system", "role": "system", "text": "You are a custom agent." }],
    "plugins": [
      {
        "id": "injector-1",
        "toolId": "contentInjector",
        "contentInjectorParam": {
          "targetPromptId": "system",
          "injectText": "Remember to use TypeScript strict mode."
        }
      }
    ]
  }
}
```

### Register the handler

Supply the same map as `WorkflowContext.promptPlugins` or through `tools.getPromptPlugins()`. `defineTool` parses the configuration under the key `${toolId}Param`. This example uses Zod as its parser.

```typescript
import { defineTool, type PromptConcatTool } from "memeloop";
import { z } from "zod";

const promptPlugins = new Map<string, PromptConcatTool>();

const configSchema = z.object({
  targetPromptId: z.string(),
  injectText: z.string(),
});

defineTool(
  {
    toolId: "contentInjector",
    displayName: "Content Injector",
    description: "Injects custom text into a target prompt",
    configSchema,

    // Called during prompt preparation
    onProcessPrompts(ctx) {
      const { targetPromptId, injectText } = ctx.config;

      ctx.injectContent({
        targetId: targetPromptId,
        content: injectText,
        position: "after", // "before" | "after" | "child"
        caption: "Injected by contentInjector",
      });
    },
  },
  { pluginRegistry: promptPlugins },
);
```

## Prompt order and history

The [registry](../packages/memeloop/src/tools/pluginRegistry.ts) skips disabled entries. A missing enabled handler fails unless marked `optional: true`. Test registration with `createHooksWithPlugins(config, { pluginRegistry: promptPlugins })` where `config` is the inner `agentFrameworkConfig` object above.

Prompt plugins process a working copy of `contributions.prompts`. The [workflow](WORKFLOWS.md) selects the processed main tree, named Persona trees and tool guides through `capabilities.promptTemplate`. In script mode, workspace guides are read on demand with `await tools.describe(name)`.

`onResponseComplete` can handle approved tool calls. Completion and post-processing hooks can influence who acts next, for example by yielding for user input. The [turn implementation](../packages/memeloop/src/loopAPI/agent-tool-loop/turnPrimitives.ts) has already saved the assistant message at this point. Do not rely on post-processing to rewrite history or remove secrets. Filter sensitive data before persisting it or sending it to a provider.

## Plugin Approval

Tool discovery and [pre-execution checks](HOOKS.md) are separate. For a confirmation request, bind the response to the original runtime, run, conversation, agent, tool name, parameter digest and approval ID. Respect cancellation and timeout. See the [approval broker](../packages/memeloop/src/tools/approval.ts). Test denial, unload during an active call and mismatched approvals, not just the success path.
