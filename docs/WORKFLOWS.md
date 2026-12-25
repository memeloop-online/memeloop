# Personas and workflow execution

For examples of conversation tool discovery, delegation and file delivery see the [workflow guide](../website/i18n/en/docusaurus-plugin-content-docs/current/workflows.md) · [中文](../website/docs/workflows.md). This page covers the execution contracts behind those examples.

## What belongs in a Persona?

A workflow is executable MJS: it controls iteration, delegation, tool disclosure and prompt order. A `Persona` is a portable preset for one workflow. Change the Persona to give two reviewers different instructions. Change the workflow to require both reviews before delivery. The host supplies tools and enforces access in either case.

Import `getBuiltinPersonas`, `toPersona`, `toStoredPersona` and `type Persona` from `memeloop`. `getBuiltinPersonas()` returns fresh editable presets. To change a bundled preset in this repository, edit its [JSON](../packages/memeloop/src/loopProfiles/), not the generated sources.

| Portable Persona field | Meaning |
| --- | --- |
| `id`, `name`, `description`, `version?` | Required identifier, display name and description; optional version string |
| `scriptReference` | Workflow to run, e.g. `{ kind: 'builtin', id: 'builtin:agent-tool-loop/default' }` |
| `contributions` | Required object; `{}` is valid. Its only fields are the three optional entries below. |
| `contributions.prompts?: PromptNode[]` | Root nodes of the main prompt tree |
| `contributions.promptTrees?: Record<string, PromptNode[]>` | Additional trees keyed by name, e.g. `rules` |
| `contributions.settings?: Record<string, string \| number \| boolean>` | Saved values, not a settings schema. Numbers must be finite. |

The [workflow settings resolver](../packages/memeloop/src/loopAPI/workflowCapabilities.ts) checks declared settings against the selected MJS. For a new run it prefers a valid Persona value, then the host preference, then the declared default.

## Convert a profile or read the active Persona

`toPersona(profile)` returns a detached `Persona` from a `LoopProfile`. It throws `TypeError` without an explicit `scriptReference`. It copies the identity, script reference, prompt trees and saved settings, excluding host permissions, model routes, plugins and conversation inputs. If the profile has no prompt template, it can import legacy `systemPrompt` text as a root node. An explicit `[]` stays empty.

Use `toStoredPersona(persona)` at a host storage boundary. It validates `contributions` and replaces it with `agentFrameworkConfig`, defaulting omitted `prompts` to `[]` and initializing `plugins: []`. It does not write to storage. Never pass both representations. Keep [prompt plugins](PLUGINS.md), tool exclusions (`disabledTools`) and per-conversation text (`workflowInputs`) in the host configuration, not in `contributions`. Credentials and device grants stay with the host.

Both `agent-tool-loop` and `agent-agent-loop` workflow scripts expose a read-only `ctx.persona` getter. Each read returns a detached copy if the active profile has an explicit `scriptReference`, otherwise `undefined`. Editing the copy does not update the running workflow. For example, `ctx.persona?.contributions.settings?.threshold` reads the saved override, not the resolved value after host preferences and defaults.

## How prompt trees reach the model

The [default workflow](../packages/memeloop/src/loops/agent-tool-loop/default.mjs) selects `['profile', 'toolGuides']`. A custom MJS can select a named tree as well:

```js
export const capabilities = {
  promptTemplate: ['profile', 'persona:rules', 'toolGuides'],
};
```

`profile` selects the main tree after prompt plugins run. `persona:rules` selects `contributions.promptTrees.rules`. Unselected trees and missing slots contribute nothing. `toolGuides` supplies authorized guides in native mode and is empty during script discovery. Include `profile` exactly once and never repeat a segment.

The [compiler](../packages/memeloop/src/promptUtilities/promptConcat.ts) walks each tree in order. Give nodes distinct IDs within a tree. A root defaults to `system`; a child without a role appends text to its nearest message, while a child with a role starts a separate message. A disabled node skips its subtree. An empty main tree stays empty, even if a stored definition has legacy `systemPrompt` text.

The [request builder](../packages/memeloop/src/loopAPI/agent-tool-loop/modelMessages.ts) prefixes **all system messages**, including retained compaction summaries, before examples, guides and ordinary history. A `system` rule therefore precedes a `user` example even when `persona:rules` follows `profile`. Reordering guides does not change their role or grant tool access.

## Choose the right tool surface

| Caller | Tool and arguments | Result |
| --- | --- | --- |
| A core or orchestration workflow with the child-run capability | `ctx.tools.call('runChildAgent', { profileId, prompt })` | Child `profileId`, `conversationId`, `steps` and `text` |
| The model's `runToolScript` module, if the tool is available | `tools.call('spawnAgent', { definitionId, message })` | Bounded `summary` and `conversationRef` |
| A host using the optional `task` tool | `task` with `agent`, `prompt` and optional `background` | Profile-based delegation; see [agent profiles](AGENTS.md) |

Tools belong to the caller's catalog. The host supplies `WorkflowContext` to the runtime. A workflow's script context is narrower; do not add workflow-only control operations to a provider's list of model tools. `runScript` outside a conversation receives only the operations its caller supplies.

Both [core](../packages/memeloop/src/loopAPI/agent-tool-loop/directRunner.ts) and [orchestration](../packages/memeloop/src/loopAPI/agent-agent-loop/loop.ts) workflows bind `ctx.tools`. Check `await ctx.tools.list()` for available operations. This MJS example destructures `ctx` and assumes `runChildAgent` is available:

```js
export default async function run({ tools, input, finish }) {
  const draft = await tools.call('runChildAgent', {
    profileId: 'memeloop:general-assistant', prompt: input.message,
  });
  const review = await tools.call('runChildAgent', {
    profileId: 'memeloop:code-assistant', prompt: `Check this draft:\n${draft.text}`,
  });
  finish(review.text);
}
```

The [workflow tool adapter](../packages/memeloop/src/loopAPI/agent-agent-loop/workflowTools.ts) exposes `runChildAgent` only when the runtime supports child runs. Use installed profile IDs. The script chooses order, concurrency, retry limits and how to combine results. The runtime allocates run identities, forwards child progress and propagates cancellation. The [quality-gate example](../packages/memeloop/src/loops/agent-agent-loop/quality-gate.mjs) illustrates bounded review and checkpointing. Only rely on checkpoints where the executor supplies durable support. [Run recovery](HOST_INTEGRATION.md) is a separate host responsibility.

## Trace the default conversation workflow

The [default MJS](../packages/memeloop/src/loops/agent-tool-loop/default.mjs) uses a [turn context](../packages/memeloop/src/loopAPI/agent-tool-loop/contracts.ts). It is not the model's `source` module or the coordinating context above.

1. Create state and call `startTurn`. Honor an early stop. In the JavaScript `while` loop, freeze the inbox before each `yield* ctx.runIteration(state)`.
2. Core prepares the model request, streams steps, checks tool permissions and records outcomes. The [provider request](../packages/memeloop/src/loopAPI/agent-tool-loop/modelMessages.ts) can advertise a narrower tool set than the [script executor](../packages/memeloop/src/loopAPI/agent-tool-loop/toolScriptExecution.ts). Discovery never grants permission.
3. On a final reply, the default workflow can call [`agent.beforeTurnEnd@1`](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki-contributions.md) before returning. Custom modules must explicitly declare and invoke their own contribution points. End the turn with `stopTurn` in `finally`.

The module's capabilities define disclosure, prompt order, inbox support, send modes, goals and composer actions. Core applies durable history and permission rules. Keep model credentials, storage operations, approval UI and cancellation in the host/runtime boundary. See [lifecycle hooks](HOOKS.md) and [plugin registration](PLUGINS.md).

## Conversation invitations

An inbox-enabled workflow can receive a saved invitation with source conversation, title, message ID, author and preview. Idle recipients can wake; active recipients consume invitations at a model request boundary after preceding tool results. Retries keep that request's snapshot.

If available, `conversation_readMessages` takes `{ conversationId, messageId, before, after }` for context or `{ conversationId, tail }` for the latest messages. `conversation_send` uses the target `conversationId`, a stable `deliveryId` and either `message` or `messageIds`. Sending to an existing conversation is distinct from starting a child run.
