# Plugins

Use a runtime plugin to add trusted executable capabilities to a host. Use a prompt plugin to configure a registered handler for a particular workflow. Neither is a [Wiki contribution point](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki-contributions.md) or a substitute for the [host's session and UI adapters](HOST_INTEGRATION.md).

## Runtime plugins

Runtime plugins execute with the host process's privileges. File discovery is disabled by default in `memeloop-cli`, including ordinary mode. Enabling plugins requires a non-empty allowlist of exact plugin directories; merely entering a repository containing `.memeloop/plugins` never authorizes its code.

### Register a Persona

This example contributes a reviewer to one runtime. With `MEMELOOP_PLUGINS_DIR=/opt/memeloop/plugins`, allow its directory in the CLI configuration. The [file loader](../packages/memeloop-cli/src/plugin/filePluginLoader.ts) checks the discovered directory against the allowlist; an allowlist entry alone is not a search path.

```yaml
plugins:
  enabled: true
  allowedPaths:
    - /opt/memeloop/plugins/team-review
```

In `team-review/memeloop-plugin.json`, declare each Persona ID in `manifest.exports.personas`. `minMemeloopVersion` refers to the SDK, not the CLI:

```json
{
  "name": "team-review",
  "version": "1.0.0",
  "description": "Review reports against their sources",
  "minMemeloopVersion": ">=0.6.0",
  "entry": "index.mjs",
  "exports": {
    "personas": ["team:reviewer"]
  }
}
```

In `team-review/index.mjs`, call `api.registerPersona` with the same ID. The plugin supplies instructions; the host must supply the selected `file-read` tool.

```javascript
export default {
  name: "team-review",
  activate(api) {
    api.registerPersona({
      id: "team:reviewer",
      name: "Reviewer",
      description: "Check reports against their sources.",
      workflow: { kind: "builtin", id: "builtin:agent-tool-loop/default" },
      contributions: {
        prompts: [{ id: "system", role: "system", text: "Flag unsupported claims." }],
      },
      toolPolicy: { allowedTools: ["file-read"] },
    });
  },
};
```

`registerPersona` accepts an `AgentDefinition`. Its `toolPolicy` stays with the host, outside the [portable Persona](WORKFLOWS.md#what-belongs-in-a-persona). The loader removes the registration on unload; it does not create or delete a user's stored definition. For a role with its own permission rules, [register a delegation profile](AGENTS.md) and pass its ID as `profileId` to `agent-delegate`.

### Check required tools

Supply `apiOptions.loopRegistry` to `PluginLoader`. After activation, use that same registry and the host's tool registry to check the registered ID:

```ts
import { resolvePersonaCapabilities, type ResolvePersonaCapabilitiesOptions } from "memeloop";

export function checkReviewer(
  registries: Pick<ResolvePersonaCapabilitiesOptions, "loopRegistry" | "toolRegistry">,
) {
  return resolvePersonaCapabilities({ ...registries, profileId: "team:reviewer" });
}
```

The result is a detached, frozen definition. A missing registration raises `PERSONA_NOT_FOUND`. Missing IDs from `toolPolicy.allowedTools`, excluding explicitly disabled IDs, raise `PERSONA_TOOL_CAPABILITY_MISSING` with `missingToolIds`. Checking availability neither installs a tool nor authorizes a call.

### Activation and ownership

The CLI resolves `entry` inside the plugin directory and removes that field before passing the manifest to Core. Unknown fields, invalid semver, control characters and oversized values are rejected. Every export set must match activation: `personas`, `agentProfiles`, `tools`, `hooks`, `loopDefinitions`, `loopPlugins` and `modelProviders`. For example, `api.registerTool` contributes a tool ID and `api.registerOwnedHook` contributes a [hook type](HOOKS.md).

Activation is atomic: conflicts, export drift, timeouts, or activation errors roll back registrations. On unload, the loader first closes the plugin to new tool requests, drains calls that already started, bounds asynchronous cleanup, and removes the plugin's tools, schemas, and hooks even when another disposer fails. The default activation, drain, and cleanup budgets are 10 seconds and can be configured on `PluginLoader`. Loader errors are surfaced through the host's `onError`/logger rather than silently ignored.

Programmatic hosts should create one `PluginLoader` and `PluginRegistryManager` per runtime, inject the host's permission-aware registries through `apiOptions`, and call `await loader.unloadAllPlugins()` during shutdown. There is no process-global plugin loader or registration manager.

`WorkflowContext.tools` belongs to the host. Core neither clones nor disposes it. Give each runtime its own mutable registry or narrow facade. You can share immutable implementations, but sharing a registration map would let unloading one plugin affect another runtime.

For TiddlyWiki, spread `createWikiHost({ instance: $tw, workspaceId, access: 'read' })` from `@memeloop/tiddlywiki` into `WorkflowContext` to supply `resolveConversationTools` and `resolveWorkflowHookHandlers`. Use a booted TW instance. In Node, `bootWiki` from `@memeloop/tiddlywiki/node` accepts `{ tiddlers }` or a Wiki folder `{ path }`. The [embedding example](../website/i18n/en/docusaurus-plugin-content-docs/current/embed.md) verifies a native filter and action using `access: 'trusted'`. Read access only exposes directory inspection. The host owns IPC, storage, lifecycle, permissions and any caching.

Publish [Wiki contributions](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki.md) as tiddlers, not runtime plugin manifests. Put the `$:/tags/AI/Tool` tag and `name`, `description`, `language` and `parameters` on the `application/javascript` module itself in `.js.meta` with `module-type: ai-tool`. No second declaration points at the JS. Workflow hooks still use `ai-entry`; Desktop's `kind: action` and `kind: mjs` still use their Desktop declarations.

## Prompt plugins

Keep reusable instructions in the [Persona](WORKFLOWS.md). A host can register a handler to change a working copy of the main tree at request time. Its configuration belongs in `toolPolicy.options`, keyed by the registered tool ID. Use `extensions` only to select registered workflow extensions, not to store tool parameters.

### Host configuration

Each `toolPolicy.options` key binds one registered handler. Its value is the parameter object itself. Use `{}` for a handler with no required parameters; omit the key to leave it unbound. Only `contributions` in this host definition fragment belongs to the portable Persona.

```json
{
  "contributions": {
    "prompts": [{ "id": "system", "role": "system", "text": "Review the notes." }],
    "promptTrees": { "rules": [{ "id": "brief", "text": "Keep the review short." }] }
  },
  "toolPolicy": {
    "options": {
      "notes": { "limit": 2 }
    }
  }
}
```

### Register the handler

Supply the same map as `WorkflowContext.promptPlugins` or through `tools.getPromptPlugins()`. In every phase, `defineTool` excludes the reserved `approval`, `optional` and runtime-only `toolId` fields before parsing the parameters into `ctx.config`. Here that leaves `{ limit: 2 }`. The host still uses `approval` for execution and `optional` for missing handlers.

```typescript
import { defineTool, toolSchemaToJsonSchema, type PromptConcatTool } from "memeloop";
import { z } from "zod";

const promptPlugins = new Map<string, PromptConcatTool>();

const selectNotes = z.object({ notes: z.array(z.string()) });

defineTool(
  {
    toolId: "notes",
    displayName: "Notes",
    description: "Select a short list of notes",
    configSchema: z.strictObject({ limit: z.number().int().positive() }),
    llmToolSchemas: { selectNotes },
    onProcessPrompts(ctx) {
      ctx.registerModelTool({
        name: "selectNotes",
        description: `Keep the first ${ctx.config.limit} notes.`,
        inputSchema: toolSchemaToJsonSchema(selectNotes),
      });
    },
    async onResponseComplete(ctx) {
      const config = ctx.config;
      if (!config) return;
      await ctx.executeToolCall("selectNotes", async ({ notes }) => ({
        success: true,
        data: JSON.stringify(notes.slice(0, config.limit)),
      }));
    },
  },
  { pluginRegistry: promptPlugins },
);
```

`llmToolSchemas` validates call arguments. Only `onProcessPrompts` exposes `registerModelTool` to advertise a native schema. Registration neither appends schema text to prompts nor grants permission to execute. Pass `{ scriptCallable: true }` as the second argument to opt a tool into the script catalog.

## Prompt order and history

The [registry](../packages/memeloop/src/tools/pluginRegistry.ts) skips disabled tools. A missing handler fails unless marked `optional: true`. To test this binding, pass the `toolPolicy` object to `await createHooksWithPlugins(toolPolicy, { pluginRegistry: promptPlugins })`. Use `createWorkflowHooks()` for a fresh set of prompt hooks without configured handlers.

For request-specific edits, use `ctx.prompts` or `ctx.findPrompt(id)` in `onProcessPrompts` to work on a copy of the main tree. The [workflow](WORKFLOWS.md) selects and orders that tree, named Persona trees and tool guides in its MJS module:

```js
export const capabilities = {
  toolDisclosure: "native",
  promptTemplate: ["persona", "persona:rules", "toolGuides"],
};
```

Here `persona:rules` selects `contributions.promptTrees.rules`. System messages still come first. Omitting `toolGuides` leaves out guide text without removing registered schemas. In script mode that segment is empty. `await tools.tree()` returns groups and counts. `await tools.tree('wiki')` browses a group; `(await tools.search('wiki')).items` ranks matching tools across groups. Only the tree branch returns an array directly. `await tools.describe(name)` returns the full description and available `parameters`. If the host offers `wiki-catalog`, call it as an ordinary tool with `{ operation: 'browse' }`, `{ operation: 'search', query }` or `{ operation: 'read', title }`. Discovery does not execute `wiki-run-query` or `wiki-run-action`, or grant permission to call them.

Authorized Wiki Actions, DataSources and JS tools are directly searchable and grouped by plugin in `tools.tree()`. Pass the returned `name` unchanged to `describe` or `call`. Use `source.type`, `source.pluginTitle`, `source.tiddlerTitle` and `source.origin` for attribution, not the caption or a parsed name. The catalog is optional for execution and useful for reading longer documentation. See the [calendar example](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki.md).

`onResponseComplete` can handle approved tool calls. Completion and post-processing hooks can influence who acts next, for example by yielding for user input. The [turn implementation](../packages/memeloop/src/loopAPI/agent-tool-loop/turnPrimitives.ts) has already saved the assistant message at this point. Do not rely on post-processing to rewrite history or remove secrets. Filter sensitive data before persisting it or sending it to a provider.

## Plugin Approval

Tool discovery and [pre-execution checks](HOOKS.md) are separate. For a confirmation request, bind the response to the original runtime, run, conversation, agent, tool name, parameter digest and approval ID. Respect cancellation and timeout. See the [approval broker](../packages/memeloop/src/tools/approval.ts). Test denial, unload during an active call and mismatched approvals, not just the success path.
