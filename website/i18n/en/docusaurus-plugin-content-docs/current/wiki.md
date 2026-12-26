---
title: Build a programmable Wiki chat client
sidebar_label: Programmable Wiki client
---

This walkthrough uses a test Wiki and the current implementation. To add a single end-of-turn reminder to the default workflow, see [Wiki contributions and workflow hooks](./wiki-contributions.md). Use builds of Desktop, Core and CLI that support the relevant interfaces; older releases may differ.

Start with three fictional picnic tasks. Ask the assistant to list them, complete one, then compare the old and new results. Keep two scopes in mind:

- **The view owns the UI.** `tidgi-language-model` reads layouts and slots from the Wiki displaying chat. React manages the conversation, windowed history and streaming text. TW-React mounts widgets inside that view.
- **The conversation selects the workspace.** Desktop discovers workflows, instructions, tools and providers in the primary Wiki saved for the conversation. Opening another Wiki tab does not redirect calls. For this walkthrough, display and select the same Wiki and choose local execution.

## Try the picnic board

1. Use a TidGi Desktop build with Wiki extension support, a configured model and a disposable folder Wiki. Install `tw-react` and `tidgi-language-model`. A standalone browser Wiki can display the board but lacks Desktop's conversation and consent services.
2. Stop the Wiki. Copy the entire `examples/board` directory from [tidgi-language-model](https://github.com/tiddly-gittly/tidgi-language-model) to `<wiki>/plugins/board`. Check that `plugin.info` is directly inside it and keep all `.meta` files. No `tiddlywiki.info` edit is required. Restart the Wiki and refresh the view.
3. Open `$:/plugins/linonetwo/board/readme`. Look for `map`, `signs` and `water`. Open a saved conversation in **MemeLoop Agent** or the **MemeLoop** sidebar and select this workspace. While idle, choose **Picnic board / 野餐看板** under Workflow. Review the source and code before approving.
4. Ask: “Call `board_list`, pass its cards to `board_summary` and make no edits.” Review each tool when prompted. Expect `todo: 1, doing: 1, done: 1`.
5. Ask: “Use `board_set_status` to mark map done, then list and summarize again.” The action returns `map:done`. The new counts are `0, 1, 2`. Expand the earlier list: it should still show `todo`. Its link opens the live board.
6. Keep the live board open and ask: “Highlight map with `board_highlight`.” Expect `map` and a ★ next to just the map card. Reload the bound view to clear the star. Card status does not change.

The sample tools operate only on the example data. To reset, keep the plugin installed and delete only the local overrides you created at `$:/plugins/linonetwo/board/Card/<id>`. The shadows reappear. To uninstall, restore the previous workflow, stop the Wiki and move the plugin folder out.

## Arrange the three layout regions

Put `<$memeloopAgentChat mode="full" layout="PicnicLayout"/>` in a tiddler, or use `mode="sidebar"`. `agentId` selects a conversation. `tiddler` looks up conversations in that tiddler's `memeloop-relatedChats` list; it **does not bind a workspace**. Create this WikiText tiddler:

```text
title: PicnicLayout

<$memeloop.header/>

[[Open live board|$:/plugins/linonetwo/board/readme]]

<$memeloop.messages/>

<$memeloop.composer/>
```

For a Wiki-wide default, set the text of `$:/config/AI/UI/Layout` to `PicnicLayout`. The widget's `layout` attribute takes precedence; `layout=""` selects the standard shell. The template sees `conversationId`. The host imports the three placeholders into the layout scope. Use each exactly once and do not nest another chat widget. An empty or missing template title uses the standard shell; missing or duplicate regions fall back to header, messages and composer in that order. Moving regions reuses the same session and composer rather than starting another message reader.

## The 13 UI slots

Tag an ordinary tiddler or plugin shadow with `$:/tags/AI/UI/` plus one suffix below. Non-drafts follow TW tag order; use the tag's `list` or a contribution's `list-before` and `list-after` fields. Each mount has its own `conversationId`. Message slots and both filters also receive `messageId`, `turnId` and `messageRole`.

| Suffix | Contribution |
| --- | --- |
| `ChatHeader` | Links or controls next to the title |
| `ConversationMenu` | Contents of the conversation menu popover |
| `Settings` | Contents of the conversation settings popover; persistence is up to the plugin |
| `ChatEmpty` | Empty conversation content |
| `ChatToolbar` | Content before the built-in composer controls |
| `ComposerSelectors` | Content after the built-in selectors |
| `ComposerActions` | An item in the plus menu, labeled by `caption` and `description`; its action text runs on click with `draft` |
| `ComposerFooter` | Content below the composer |
| `MessageHeader` | Content before the body |
| `MessageActions` | Buttons immediately after the body |
| `MessageFooter` | Content after message actions |
| `MessageBodyFilter` | Select a replacement template for non-streaming `messageText` |
| `ToolResultFilter` | Match the exact `tool` field; read `toolName`, `toolCallId` and `toolResult` |

Display tiddlers can contain WikiText or name a registered TW widget in the `widget` field. Restart the Wiki after changing widget JS. Menu and settings buttons appear only when they have contributions.

### Add an action beside a message

Create this WikiText tiddler to show the selected message identifier in a notification:

```text
title: $:/plugins/example/show-message
tags: $:/tags/AI/UI/MessageActions

<$button>
Show message ID
<$action-sendmessage $message="tm-notify" $param="$:/plugins/example/notice" id=<<messageId>>/>
</$button>
```

Create `$:/plugins/example/notice` with `<<id>>` as its body. Each template has access to `conversationId`, `turnId`, `messageId` and `messageRole`. Use the same pattern to open a board, save a reference or navigate to a source tiddler.

### Add a searchable composer action

Each `ComposerActions` tiddler contributes a menu entry. Its Action Widgets run on click. The current input is passed as the `draft` variable. This example saves it in a temporary tiddler.

```text
title: $:/plugins/example/capture
caption: Save draft
description: Keep the draft in this Wiki
tags: $:/tags/AI/UI/ComposerActions

<$action-setfield $tiddler="$:/temp/example/draft" text=<<draft>> source=<<conversationId>>/>
```

### Change the display without rewriting history

A filter tiddler contains a filter, not a template. The first filter whose first result names an existing template wins. Otherwise the default renderer stays in place. The sample's `ui/ToolResultFilter.tid` takes over only when `board_list` has a card array:

```text
title: $:/plugins/linonetwo/board/ToolResultFilter
tags: $:/tags/AI/UI/ToolResultFilter
tool: board_list

[<toolResult>jsontype[cards]match[array]then[$:/plugins/linonetwo/board/Result]]
```

`toolResult` is the JSON string of the presentation `payload`, not the full execution record. It is empty if there is no payload. `toolCallId` can be empty if pairing is ambiguous. Display untrusted values with `<$text text=<<toolResult>>/>`, `<$text text=<<messageText>>/>` or `jsonget` and `$text`. Never splice them into executable WikiText.

## Choose a workflow for the conversation

`Workflow.mjs.meta` supplies the tiddler fields and `Workflow.mjs` supplies the body. The declaration tiddler needs both the `$:/tags/AI/Workflow` tag and the `ai-workflow: mjs@1` field. Keep the marker on the declaration even when `entry` points to a separate source tiddler. A marker only in the JSON body does not count. This is not a TW `module-type` module. You can also store the entire example as one tiddler:

```text
title: $:/plugins/example/picnic/Workflow.mjs
tags: $:/tags/AI/Workflow
ai-workflow: mjs@1
type: application/javascript
caption: Picnic workflow
description: Handle tasks using the conversation's tools
version: 1.0.0
permissions: Model requests and conversation tools

export const capabilities = { inbox: true, promptTemplate: ['persona', 'toolGuides'] };
export default async function* run(ctx) {
  const state = ctx.createState();
  state.workflowSettings = ctx.input.workflowSettings ?? {};
  try {
    const start = await ctx.startTurn(state);
    if (start.step) yield start.step;
    if (start.action === 'stop') return;
    for (;;) {
      await ctx.freezeInbox(state);
      const iteration = yield* ctx.runIteration(state);
      if (iteration.action === 'stop') return;
    }
  } catch (error) {
    await ctx.stopTurn(state, ctx.isCancelled() ? 'cancelled' : 'error');
    throw error;
  } finally {
    await ctx.stopTurn(state);
  }
}
```

The host uses the approved source as this conversation's `workflow`. The MJS module controls the loop: `yield*` forwards steps to the host and the script uses the iteration result to decide when to stop. This example omits `toolDisclosure`, so it uses native tools. Add `toolDisclosure: 'script'` to `capabilities` for on-demand discovery like the [default workflow](./workflows.md). The example uses the host's model calls and tool approvals. It does not reproduce the built-in goal, compaction policy or every send mode. Choosing the workflow does not run `board_set_status`.

**Switch back to the built-in default workflow to try the end-of-turn reminder.** The script above returns on `stop`. It neither declares nor calls `agent.beforeTurnEnd@1`. Adding a Wiki tiddler cannot insert a hook into an arbitrary workflow. The default workflow checks once after a final reply if the turn has not been cancelled. The handler receives only tool names and success/failure counts for this turn. See [the declaration, module and verification steps](./wiki-contributions.md).

- **Entry.** `entry` names a source tiddler and defaults to the declaration itself. An `application/json` declaration is a manifest and needs a separate non-JSON entry. The tiddler named by `metadata` only needs a JSON object in its body, such as `{"entry":"Program"}`, even if its type is `text/plain`. Declaration fields override the manifest, which overrides metadata. The picker tracks the metadata and the effective entry. After a redirect, edits to the new source refresh the picker. Labels use `caption`, `name` or the title.
- **Discovery.** The host pages through saved declarations in title order and rechecks a selected workflow by title directly. Entry and metadata references are Wiki titles of up to 512 characters, excluding square brackets and control characters. Source is limited to 512 KiB. The workflow picker appears only when multiple distinct choices remain.
- **Consent.** Discovery reads fields only. Choosing a Wiki workflow retains the Persona's prompt trees, host tool policy and conversation history, binding the conversation to the workspace, origin and source snapshot. `permissions` describes intent; it grants nothing. A pinned run keeps its snapshot. If code, override origin or the declaration changes, review the new choice or restore the Persona's workflow before the next run. Changing workspace or Persona while idle clears the binding. The Wiki picker cannot switch a remote executor's workflow.

## Prompt: introduce the plugin, then load details

**Persona prompt trees and plugin guides are separate inputs.** Edit the main tree in `contributions.prompts` and named trees in `contributions.promptTrees`. The [workflow](./workflows.md) selects the trees. Preview and execution share a compiler. Omit the main tree from a conversation override to inherit it. Set it to `[]` to clear only that tree without erasing history, disabling tools or removing other selected trees.

After applying conversation overrides, the CLI appends project memory to the main tree if it has active system text and no `cli:project-memory` node. It reads `memeloop.md` in the launch directory by default. Set `projectMemory: ''` to opt out. Hosts supplying `getAgentDefinition` must provide memory explicitly. The node is not saved back to the Persona, but it does go to the model. Keep secrets out of it.

Following [TW5 #9378](https://github.com/TiddlyWiki/TiddlyWiki5/issues/9378), all three entries under `prompts/` set `plugin: $:/plugins/linonetwo/board`. Use the full ID when calling the guide. Desktop checks ownership using TW's `getShadowSource()`. The `plugin` field is optional, but a conflicting value excludes the entire entry.

A local override of a shadow still belongs to the original plugin. Creating or removing an override changes the guide revision even if the text is identical. An old revision cannot read the new guide. An unrelated local tiddler cannot add instructions to an installed plugin by copying its `plugin` field or title prefix. Without a corresponding plugin, local guides group by the `$:/plugins/author/name/…` prefix or, if absent, the full tiddler title.

| Tag | When and what to read |
| --- | --- |
| `$:/tags/AI/Prompt/Describe` | A one-sentence summary paired with the full plugin ID in the `guide` field of `wiki_plugin_guide` |
| `$:/tags/AI/Prompt/DataSource` | Field meanings in the body and a reusable filter in the `filter` field |
| `$:/tags/AI/Prompt/Actions` | Tool names, arguments, write limits and verification steps in the body |

When the catalog offers `wiki_plugin_guide`, the default script mode keeps the guide out of the request prefix. Inside `runToolScript`, use `await tools.describe('wiki_plugin_guide')` to read the summary in the description and `await tools.call('wiki_plugin_guide', { pluginTitle: '$:/plugins/linonetwo/board' })` to read `dataSources` and `actions`. In native mode, templates that include `toolGuides` quote the summary in a `user`-role node without creating a new user turn.

The guide does not run filters or actions. Paste this expression into TW's advanced filter search. It should return three titles before and after the edit:

```text
[all[tiddlers+shadows]prefix[$:/plugins/linonetwo/board/Card/]tag[$:/plugins/linonetwo/board/Card]sort[title]]
```

## Tool: where code runs and what it can change

Each `$:/tags/AI/Tool` declaration needs `name` (1–64 ASCII letters, digits, underscores or hyphens), a non-empty `description`, `parameters` (a JSON Schema string with root `type: "object"`) and `kind`. Avoid collisions with other conversation and built-in tools. `location` is optional but must agree with the table below. Here is the example from `tools/SetStatus.tid`:

```text
title: $:/plugins/linonetwo/board/Tools/SetStatus
tags: $:/tags/AI/Tool
name: board_set_status
description: Update the status of one sample picnic card
kind: action
location: wiki
parameters: {"type":"object","properties":{"id":{"type":"string","enum":["map","signs","water"]},"status":{"type":"string","enum":["todo","doing","done"]}},"required":["id","status"],"additionalProperties":false}
action: $:/plugins/linonetwo/board/SetStatus
result: $:/plugins/linonetwo/board/StatusResult
```

| `kind` / `location` | Entry and return value |
| --- | --- |
| `action` / `wiki` | The Wiki process runs fixed WikiText named by `action`. Read `<<arg-id>>`, `<<arg-status>>`, full JSON `<<args>>` and `<<workspaceId>>`; `currentTiddler` is the declaration title. The optional `result` template renders to plain text after the action, otherwise the return is `null`. No browser DOM |
| `action` / `client` | The primary Wiki view of the conversation's bound workspace runs the fixed action and renders the optional result template in that same view. Variables and return values are as above. An `action` without `location` defaults to `wiki` |
| `module` / `wiki` | `module` must exactly name a boot-registered `type: application/javascript`, `module-type: tidgi-ai-tool` tiddler. Export `exports.execute = async (args, { $tw, workspaceId, signal }) => …`. Restart after edits. `board_list` returns `{result:{cards}}`; Core projects the inner object for display |
| `mjs` / `client` | The declaration body is a self-contained `export default async ({ input, tools }) => …`. The receiving Desktop host uses `runScript` in a dedicated Worker, not the browser view. There is no direct `$tw`. Use `await tools.list()` for child tool summaries. `await tools.call(name, args)` can only invoke authorized children |

`tools/Highlight.tid` declares `kind: action`, `location: client` and accepts only `map`, `signs` or `water` as `id`. `HighlightAction.tid` sets `$:/temp/linonetwo/board/highlight` from `<<arg-id>>`. `HighlightResult.tid` reads it back. Desktop sends the request through `wikiOperationInBrowser` only after consent, revision checks and argument validation. Before writing, the view checks its workspace, the declaration and the origin and content of both templates. A missing or out-of-sync view fails the call. There is no fallback to the active tab or server. Changing the execution location changes the revision and requires fresh approval.

`board_summary` also uses `client`. Its `kind: mjs` runs in a dedicated Worker on the Wiki host. It can compute from `{cards}` alone, or accept `{}` to read the cards when `board_list` is in its child catalog. This is a fixed script supplied by the plugin author. In contrast, [the model calls `runToolScript`](./workflows.md) to orchestrate the current turn's tools on the executor.

The host snapshots the conversation tool catalog. Desktop checks the binding before and after consent, scoped to conversation, workspace, requesting peer and revision. Before running, it rechecks the declaration, origin and referenced templates or module, then validates the arguments. Stale descriptors cannot execute. Pass action data as variables, not generated code. Stop can terminate an MJS Worker; server JS must cooperate with `signal`. Cancellation cannot undo a write. Only install trusted plugins: a separate thread is not a permission sandbox.

A remote executor must have device authorization and match the conversation's selected execution peer. The Wiki host checks the name and revision and records a receipt per conversation, peer, run and call ID. Repeated requests can reuse a completed result. If an earlier write has an unknown outcome, inspect the original tiddler before retrying with a new ID. Pairing does not grant control of whichever screen is open.

### Use a paired CLI for execution

1. Bind the board workspace on the desktop. Start with a workflow installed on the executor. Under **Execution location**, choose a paired CLI with agent execution enabled. The desktop hosts the Wiki; the CLI runs the conversation turn.
2. From the desktop Wiki, send “Call `board_summary` once with an empty object and report the count for each status.” Review the summary script and the card reader separately when prompted.
3. Expand `board_summary` to inspect its `board_list` child. When both peers support nested calls, `tools.call` returns to the executor for permission checks and parent/child IDs before dispatch to the appropriate host. Only the summary goes into the next model request. With an older peer, call `board_list` explicitly and pass `cards` to the summary tool.

The child catalog is valid only during that parent call. Stop propagates down the call tree. The script source stays on the Wiki host. The CLI receives tool names, descriptions, parameter schemas, revisions and optional guide summaries. Invocations also exchange arguments and results. Each conversation requires its own authorization.

If the CLI runs the default workflow, the paired Desktop can also supply an end-of-turn hook. It runs in the originating Wiki. In `exports.execute({ tools })`, `tools` is an array of counts, not the `tools.call` interface used by `board_summary`. Approving a handler does not authorize a card edit. A reminder asks the assistant to review the task; whether to update anything and which tool to use depend on the task and the tools available this turn.

Compare the conversation history with the latest model request. The reminder appears as an `agent` step with `metadata.workflowInput` in the original turn. For that step, the provider receives only the `user` role and the reminder text, never `hidden: true` or workflow metadata.

## Provider: declare a route, keep credentials on the host

This optional tiddler is **not installed by the board**. Replace the invalid example endpoint with an OpenAI-compatible endpoint you control and have configured in Desktop.

```text
title: $:/plugins/example/models/Route
tags: $:/tags/AI/Provider
type: application/json

{"plugin":"$:/plugins/example/models","id":"team","name":"Team models","baseUrl":"https://models.example.invalid/v1","models":[{"modelId":"notes","wireModelId":"team-notes-v1","apiMode":"chat-completions"}]}
```

1. The body is strict JSON. `modelId` is the logical name in the picker, `wireModelId` the upstream identifier, and `apiMode` either `chat-completions` or `responses`. Each declaration lists 1–128 models. The host reads the entire directory in pages of 64 declarations sorted by title. Review the model routes page by page before choosing a local account. The host manages secrets and request headers.
2. Use HTTPS. HTTP is allowed only for `localhost`, `127.0.0.1` and `[::1]`. No user info, query strings or fragments. Enable a local OpenAI-compatible account with a key and the same normalized endpoint. With local execution or a paired executor selected, choose the model in the bound workspace's picker and confirm the account binding. Manage or revoke access through the active Wiki provider's plus-menu action.
3. **Account binding** is scoped to workspace and provider identity. Identity includes workspace, plugin, `id`, normalized endpoint and model routes. A display-name change preserves it; a route change needs fresh approval. Keys stay on the host, out of the Wiki and off the execution device.
4. **Model forwarding is authorized per conversation.** The provider does not become a global device model. The remote executor must be locally paired, authorized and selected by the active conversation. The model owner checks the selected owner, provider, model and local credentials. Inference also requires a running, uncancelled turn requested by that owner. Pairing or binding an account alone does not grant access to another conversation or device.

**Missing extension?** Start with an open, saved, non-preview conversation bound to a running primary Wiki, not a sub-Wiki or hibernated workspace. Check `.meta` files, tags, names, schemas, overrides and module restarts. A refreshed WikiText template does not mean server JS has reloaded.
