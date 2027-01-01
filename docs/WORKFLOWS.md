# Personas and workflow execution

For examples of conversation tool discovery, delegation and file delivery see the [workflow guide](../website/i18n/en/docusaurus-plugin-content-docs/current/workflows.md) · [中文](../website/docs/workflows.md). This page covers the execution contracts behind those examples.

## What belongs in a Persona?

A workflow is executable MJS: it controls iteration, delegation, tool disclosure and prompt order. A [Persona](../packages/memeloop/src/loopAPI/persona.ts) is a portable preset for one workflow. Change the Persona to give two reviewers different instructions. Change the workflow to require both reviews before delivery. The host supplies tools and enforces access in either case.

Import `getBuiltinPersonas`, `getBuiltinPersona` and `type Persona` from `memeloop`. List editable presets with `getBuiltinPersonas()` or look one up by ID with `getBuiltinPersona(id)`; a missing ID returns `undefined`. To change a bundled preset, edit its [JSON](../packages/memeloop/src/personas/), not the generated sources. For a runtime plugin, [register a Persona and check its required tools](PLUGINS.md#register-a-persona).

| Portable Persona field                                                           | Meaning                                                                              |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `id`, `name`, `description`, `version?`                                          | Required identifier, display name and description; optional version string           |
| `workflow?: WorkflowReference`                                                   | One MJS reference, e.g. `{ kind: 'builtin', id: 'builtin:agent-tool-loop/default' }` |
| `contributions?`                                                                 | Optional instructions and saved workflow settings, described below                   |
| `contributions.prompts?: PromptNode[]`                                           | Root nodes of the main prompt tree                                                   |
| `contributions.promptTrees?: Readonly<Record<string, PromptNode[]>>`             | Additional trees keyed by name, e.g. `rules`                                         |
| `contributions.settings?: Readonly<Record<string, string \| number \| boolean>>` | Saved values, not a settings schema. Numbers must be finite.                         |

Set `workflow` on an executable preset. A host that injects a script or runs no MJS can omit it. A reference names a built-in (`kind: 'builtin'`, `id`), an import (`kind: 'specifier'`, `specifier`) or inline code (`kind: 'source'`, `source`, optional `name`). The host admits executable code. Core derives the executor internally with `workflowHostId({ workflow })`; source and specifier modules use the ordinary conversation engine. The MJS controls its own loop.

The [workflow settings resolver](../packages/memeloop/src/loopAPI/workflowCapabilities.ts) checks declared settings against the selected MJS. For a new run it prefers a valid Persona value, then the host preference, then the declared default.

## Store the definition and expose only the Persona

`AgentDefinition` extends `Persona`. Persist its fields directly, as in the [reviewer example](../packages/memeloop/README.md#customize-a-persona). The following host fields can also be conversation overrides. This example assumes a registered `lookupStock` tool and a workflow that declares a `brief` action:

```json
{
  "toolPolicy": {
    "allowedTools": ["lookupStock"],
    "disabledTools": ["conversation-send"]
  },
  "workflowInputs": { "brief": "Check the west warehouse only." }
}
```

`allowedTools` selects tools for native disclosure. `disabledTools` excludes actual tool or group IDs from discovery, native calls and script dispatch. A conversation selection or approval cannot lift a host denial. `toolPolicy.options` passes per-tool configuration to [registered handlers](PLUGINS.md#host-configuration); it neither registers nor grants a tool. `workflowInputs` holds strings keyed by workflow action ID. Keep host preferences, model routes, credentials and grants out of `contributions`.

For MJS, `toPersona(definition)` projects trusted portable fields into a detached copy. It is not a load or save step. Read `ctx.persona?.contributions?.settings?.threshold` for a saved value, not the resolved default. The projection excludes host policy, conversation inputs and device-specific fields.

## How prompt trees reach the model

The [default workflow](../packages/memeloop/src/loops/agent-tool-loop/default.mjs) selects `['persona', 'toolGuides']`. A custom MJS can select a named tree as well:

```js
export const capabilities = {
  promptTemplate: ["persona", "persona:rules", "toolGuides"],
};
```

`persona` selects the main tree after prompt plugins run. `persona:rules` selects `contributions.promptTrees.rules`. Unselected trees and missing slots contribute nothing. `toolGuides` supplies authorized guides in native mode and is empty during script discovery. Include `persona` exactly once and never repeat a segment.

The [compiler](../packages/memeloop/src/promptUtilities/promptConcat.ts) walks each tree in order. Give nodes distinct IDs within a tree. A root defaults to `system`; a child without a role appends text to its nearest message, while a child with a role starts a separate message. A disabled node skips its subtree. In an override, omission inherits the tree and `[]` deliberately clears it. Keep the tree intact for editing and storage; flatten it only when a consumer needs text.

The [request builder](../packages/memeloop/src/loopAPI/agent-tool-loop/modelMessages.ts) prefixes **all system messages**, including retained compaction summaries, before examples, guides and ordinary history. A `system` rule therefore precedes a `user` example even when `persona:rules` follows `persona`. Reordering guides does not change their role or grant tool access.

### Context decisions belong to the workflow

The [default MJS](../packages/memeloop/src/loops/agent-tool-loop/default.mjs) installs one `createCompactionPolicy(settings, ctx.hooks)` per turn. A custom workflow sets `state.compaction` itself; exporting `createCompactionPolicy(settings)` with `manual(slice)` also opts into idle handoff before a prompt edit. There is no hard-coded list of strategy names. See the [TypeScript contract](../packages/memeloop/src/loopAPI/agent-tool-loop/workflowCompaction.ts).

- `decide({used, budget, hasTool, fits, prompt})` runs before each ordinary model request, including long tool turns. Return nothing, `{type:'append', text, slot}` for a one-request tail instruction, or `{type:'replace', target, render}` for a new context boundary. A zero target selects the latest safe cut, **not** deletion of pending input, the active batch or stored history.
- `render(slice)` returns recovery text. It can call `slice.prefix(instruction)` to reuse the compiled request when possible, `slice.pages(instruction, route?)` to summarize only the selected prefix, or neither. `manual` and `overflow` render explicit handoffs and bounded catch-up pages. Core owns budget checks, complete batches, storage and replay. A read-only preview never invokes a renderer or plugin review.
- With local `noteHandoff` and `knowledgeWorkspaceId` enabled, the default workflow asks the agent to organize linked tiddlers through ordinary tools. An explicit `return {resumeFrom: title}` must match the last successful, nonempty `tiddler-read` from that same script and selected workspace. A valid receipt replaces history with an exact recovery instruction without making a summary request. No summary is ever written to the Wiki. If unverified, the usual hot summary applies at the threshold. A read receipt proves reachability then, not that all links are complete or that another executor has a replica.
- Persona slots `beforeContextReset`, `afterContextReset` and `compaction` are conditional text trees, not permanent additions to `promptTemplate`. The `agent.beforeContextReset@1` waterfall receives `{used, budget, prompts: []}`; handlers can return a copy with additional prompts. It never receives tool output bodies. Only the executing workflow observes tool receipts. A reminder cannot force a model to act.

## Choose the right tool surface

`agent-delegate` uses `profileId` and `prompt` in both catalogs. The default with a background service is **detach**: `await` waits for registration, not for the child's answer. Choose the return value you need:

| Caller                                                             | Tool and arguments                                                          | Result on success                                                                                         |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Either catalog, with an active conversation and background service | `agent-delegate` with `background: true` or omitted                          | `taskId`, `revision`, `state` and an optional `resourceRef`. No automatic follow-up on normal completion. |
| Core or orchestration MJS                                          | `ctx.tools.call('agent-delegate', { profileId, prompt, background: false })` | Child `text`, `profileId`, `conversationId`, `steps`, `summary` and `conversationRef`                     |
| The model's `run-tool-script` source                                 | `tools.call('agent-delegate', { profileId, prompt, background: false })`     | Bounded `summary` and `conversationRef`, not the full step history                                        |

Check discovery in the calling context. Sharing a child tool does not give model scripts the workflow's control operations, or give `ctx.tools` every model tool. Standalone `runScript` receives only the caller's tools. Without `backgroundTasks`, the workflow adapter currently waits when the option is omitted; the model tool rejects a detached request. Set `background: false` explicitly whenever you need the answer.

Both [core](../packages/memeloop/src/loopAPI/agent-tool-loop/directRunner.ts) and [orchestration](../packages/memeloop/src/loopAPI/agent-agent-loop/loop.ts) workflows bind `ctx.tools`. Use `await ctx.tools.tree()` to see available groups. The workflow and the model script share these asynchronous methods, each scoped to its own catalog:

**Breaking change:** `tools.search` now always returns a JSON object `{ items, total, nextOffset?, missed, missedByLanguage }`, not an array. Use `(await tools.search(query)).items` before `find` or `map`.

- `await tools.tree()` returns `{ root, count }[]`. Use a returned root, e.g. `await tools.tree('file', { offset: 0, limit: 20 })`, for short summaries sorted by name (default 20).
- `await tools.search(query, { offset, limit })` lists short summaries in `items` ranked by relevance (default 10). Unicode search normalizes case and width and recognizes English and Simplified or Traditional Chinese keywords. Pass `nextOffset` as the next `offset` until omitted. `missed` counts authorized searchable tools that did not match, excluding hits on other pages. `missedByLanguage` groups misses by source language (`und` if unknown). An empty query gives `items: []` and `total: 0`.
- Both pages use optional zero-based `offset` and integer `limit` from 1 to 100. Summaries contain `name` and an optional short `description`. Use `await tools.describe(name)` for the full description and available `parameters`, or `await tools.call(name, args)` directly when you know the signature.

Only the host-side [`ScriptTools`](../packages/memeloop/src/scripts.ts) adapter implements synchronous `list()`. This workflow MJS example assumes `agent-delegate` is available and passes the first child's text to the second:

```js
export default async function run(ctx) {
  const draft = await ctx.tools.call("agent-delegate", {
    profileId: "memeloop:general-assistant",
    prompt: ctx.input.message,
    background: false,
  });
  const review = await ctx.tools.call("agent-delegate", {
    profileId: "memeloop:code-assistant",
    prompt: `Check this draft:\n${draft.text}`,
    background: false,
  });
  ctx.finish(review.text);
}
```

Use [profiles](AGENTS.md) installed on the executor. The [workflow adapter](../packages/memeloop/src/loopAPI/agent-agent-loop/workflowTools.ts) also accepts a local workflow's own `conversationId` and `runId` for checkpointed calls. Do not pass either to a model script or combine them with `nodeId`. A remote child needs a supported execution route and gets its own identity. The [quality gate](../packages/memeloop/src/loops/agent-agent-loop/quality-gate.mjs) illustrates foreground review; durable checkpoints require host support.

## Request one follow-up

For one task, pass `background: { resume: 'Report the findings.', yield: true }`. For several, **leave the members detached** and call `background-task-on-finish` with their existing IDs. This is a completion condition, not a cron expression. Example `run-tool-script` source, assuming both tools and host delivery are available:

```js
export default async ({ tools }) => {
  const receipts = await Promise.all(
    ["Check the examples", "Check the links"].map((prompt) =>
      tools.call("agent-delegate", { profileId: "memeloop:general-assistant", prompt }),
    ),
  );
  const afterTasks = receipts.map((receipt) => receipt.taskId);
  await tools.call("background-task-on-finish", {
    afterTasks,
    resume: "Combine both reviews. Report any failures.",
    yield: true,
  });
  return afterTasks;
};
```

`Promise.all` here collects receipts. If registration fails partway through, list existing tasks before retrying; rejecting a promise does not cancel siblings. A join accepts 1–128 IDs from **this conversation**, not other joins or members with their own `resume`. It waits for every member to finish or be cancelled; `needsRepair` is unresolved. Check `ok` even for `finished` tasks. Cancelling a join cancels its follow-up, not the members.

`resume` is a nonblank instruction (up to 4,096 characters) for one logical follow-up. `yield: true` asks the supporting tool loop to end this turn after tool handling. It neither waits inside the script nor interrupts JavaScript. Without `yield`, the current turn can continue. [Delivery can be deferred](HOST_INTEGRATION.md#background-task-ownership).

The host binds `background-task-read` to the current conversation. Call `await tools.call("background-task-read", {})` for the newest tasks. Both `cursor` and `limit` are optional (default 32, maximum 100). Pass the page’s `nextCursor` as `cursor` for the next page. To read one task’s status, bounded result and resource reference without waiting, pass `{ taskId }` alone. Combining `taskId` with either pagination field is invalid. A saved exclusion for either former read operation disables both modes; grants and approval exceptions do not carry over.

For `background-task-update` and `background-task-cancel`, supply `taskId` and the latest **task** `revision`. Re-read on conflict. An editable task accepts `label` or `resume`; `resume: null` removes its wake-up.

## Update existing tool calls

Check saved prompts, MJS, plugins, hooks and allow/deny lists as well as example payloads. These are migrations, not promised aliases. Inspect `await tools.describe(name)` on the target host.

| Previous usage                                                                                                  | Current call                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spawnAgent` with `definitionId`/`message`, `task` with `agent`/`prompt`, or remote execution via `remoteAgent` | `agent-delegate` with `profileId`, `prompt` and optional target `nodeId`. Add `background: false` for an inline result.                                                                                           |
| `terminal.execute`, `bash`, or `mode: 'await'`                                                                  | `terminal-start` with `command` and literal `args`, or `shell: 'bash'` and command text without `args`. Use `background` for waiting.                                                                            |
| `demo.start`, `demo.screenshot`, `demo.stop`                                                                    | Start a managed service with `terminal-start` and `mode: 'service'`. After verifying readiness, use the optional `screenshot` tool with an authorized URL. Cancel the owned task or terminal session separately. |
| `read_file`, `edit_file`, `write_file`                                                                          | `file-read` shows numbered lines. `file-edit` takes exact text or anchored line edits. `file-write` replaces the whole file. See [CLI file tools](../packages/memeloop-cli/README.md#workspace-file-tools).       |
| `askUserQuestion`                                                                                               | `ask-question` with one `question`, optional `inputType`, `options`, `allowFreeform` and `timeoutMs`. The host must provide an [answer channel](HOST_INTEGRATION.md#questions-and-approvals).                    |

If the host selects [built-in plugins](../packages/memeloop/src/loopAPI/plugins/builtinToolsPlugin.ts) by ID, use `builtin:run-child-agent` and `builtin:ask-question` instead of `builtin:spawn-agent` and `builtin:ask-user-question`. Plugin IDs are not tool names.

## Trace the default conversation workflow

The [default MJS](../packages/memeloop/src/loops/agent-tool-loop/default.mjs) uses a [turn context](../packages/memeloop/src/loopAPI/agent-tool-loop/contracts.ts). It is not the model's `source` module or the coordinating context above.

1. Create state and call `startTurn`. Honor an early stop. In the JavaScript `while` loop, freeze the inbox before each `yield* ctx.runIteration(state)`.
2. Core prepares the model request, streams steps, checks tool permissions and records outcomes. The [provider request](../packages/memeloop/src/loopAPI/agent-tool-loop/modelMessages.ts) can advertise a narrower tool set than the [script executor](../packages/memeloop/src/loopAPI/agent-tool-loop/toolScriptExecution.ts). Discovery never grants permission.
3. On a final reply, the default workflow can call [`agent.beforeTurnEnd@1`](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki-contributions.md) before returning. Custom modules must explicitly declare and invoke their own contribution points. End the turn with `stopTurn` in `finally`.

The module's capabilities define disclosure, prompt order, inbox support, send modes, goals and composer actions. Core applies durable history and permission rules. Keep model credentials, storage operations, approval UI and cancellation in the host/runtime boundary. See [lifecycle hooks](HOOKS.md) and [plugin registration](PLUGINS.md).

## Conversation invitations

An inbox-enabled workflow can receive a saved invitation with source conversation, title, message ID, author and preview. Idle recipients can wake; active recipients consume invitations at a model request boundary after preceding tool results. Retries keep that request's snapshot.

If available, `conversation-read-messages` takes `{ conversationId, messageId, before, after }` for context or `{ conversationId, tail }` for the latest messages. `conversation-send` uses the target `conversationId`, a stable `deliveryId` and either `message` or `messageIds`. Sending to an existing conversation is distinct from starting a child run.
