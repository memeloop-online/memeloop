---
title: Build a programmable Wiki chat client
sidebar_label: Programmable Wiki client
---

This walkthrough uses a test Wiki to demonstrate chat and plugins in TidGi Desktop. To connect a running TiddlyWiki (TW) to your own app, start with the [embedded SDK example](./embed.md#wiki-host). To add an end-of-turn reminder to the default workflow, see [Wiki contributions and workflow hooks](./wiki-contributions.md). Use builds of Desktop, Core and CLI that support these interfaces.

Start with three fictional picnic tasks. Ask the assistant to list them, complete one, then compare the old and new results. Keep two scopes in mind:

- **The view owns the UI.** `tidgi-language-model` reads layouts and slots from the Wiki displaying chat. React manages the conversation, windowed history and streaming text. TW-React mounts widgets inside that view.
- **The conversation selects the workspace.** Desktop discovers workflows, instructions, tools and providers in the primary Wiki saved for the conversation. Opening another Wiki tab does not redirect calls. For this walkthrough, display and select the same Wiki and choose local execution.

For app integration, pair `@memeloop/tiddlywiki@0.5.0` with `memeloop@0.11.0`. Browser and React Native clients import the shared validator and types from `@memeloop/tiddlywiki/web`. See [model adapters](./adapters.md) for vendor accounts. Desktop features depend on the host build.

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

### Publish instructions as ordinary tiddlers {#wiki-directory}

The [TW5 #9378 proposal](https://github.com/TiddlyWiki/TiddlyWiki5/issues/9378) uses ordinary tiddlers. Publish just an introduction, or add tags and fields to existing queries and actions. Set `language` to the language of the instructions, such as `en` or `zh-Hans`. No separate skill system or skill tag is needed.

| Tag | What to publish |
| --- | --- |
| `$:/tags/AI/Prompt/Describe` | A short introduction in the body |
| `$:/tags/AI/Prompt/DataSource` | Name the query in `caption`, explain results and default scope in `description`, put the TW filter in `filter`. The body can document fields and examples |
| `$:/tags/AI/Prompt/Actions` | Name the action in `caption`, describe changes, variable names and formats in `description`. Put the actual WikiText action widgets and optional notes in the body |
| `$:/tags/AI/Tool` | Declare the tool on its JavaScript module. The directory searches `name` and returns metadata and `parameters` on read, never the module source |

TW's `shadowsource[]` (`getShadowSource()` in JS) identifies the plugin. A title prefix or a `plugin` field cannot establish ownership. Drafts are excluded and a local override counts once in place of its shadow. Entries without a `Describe` remain browsable and searchable. Refresh discovery when the Wiki, tiddlers, plugins or access change. Caching is a host policy; recheck the current source, revision and permissions even on a cache hit.

### Find the Wiki directory in the tool catalog

The proposal recommends including all visible introductions with their sources and languages up front. MemeLoop's **default script mode** uses progressive disclosure: the model initially sees `run-tool-script` and the `toolGuides` segment is empty. Inside a script, `await tools.tree()` returns tool groups and counts. `await tools.tree('wiki')` lists short summaries in that group by name, 20 by default. `await tools.describe(name)` returns the full description and host-supplied `parameters`. `wiki-catalog` is an ordinary tool exposed by the host when authorized. Knowing its name does not grant access. In native mode, `toolGuides` can quote authorized introductions in a `user`-role node without creating a new user turn.

`tools.search` ranks **callable tools** across groups, listing 10 short summaries in `items` by default. Authorized `Actions`, `DataSource` and JS modules are directly searchable. Use `tiddler-search` for ordinary notes. Each plugin has a `wiki:plugin:` group in `tools.tree()`; pass its returned `root` to `tools.tree(root)`. `source.type` identifies the contribution, while `source.pluginTitle` and `source.tiddlerTitle` are the full plugin and entry titles. Pass the returned `name` unchanged; it can contain escapes.

The [calendar action](https://github.com/tiddly-gittly/tiddlywiki-calendar/blob/55d4564dcdcf9e5e3078297b34285e952040512e/src/tiddlywiki-calendar/agent/Actions.tid) documents three variables in its body without a JSON Schema. Run this in a test Wiki with the plugin and its date filter loaded:

```js
export default async function ({ tools }) {
  const { items: hits } = await tools.search('新建日程');
  const entry = hits.find(t => t.source?.tiddlerTitle === '$:/plugins/linonetwo/tw-calendar/agent/Actions');
  if (!entry) return hits;
  const tool = await tools.describe(entry.name);
  if (!tool.parameters?.properties?.variables) return tool;
  return tools.call(tool.name, {
    variables: { caption: 'Breakfast', startDate: '2026-05-07T08:00:00+08:00', endDate: '2026-05-07T08:30:00+08:00' },
  });
}
```

`invoked: true` means the action ran, not that its conditions matched. Query the result to verify a write. If an entry declares a supported `parameters` object schema, pass the fields returned by `tools.describe` directly. Use the catalog to read documentation, browse multilingual introductions and inspect non-executable entries. This example expands the picnic board.

```js
export default async ({ tools }) => {
  const { items: matches } = await tools.search('wiki 目录', { offset: 0, limit: 10 });
  const catalog = matches.find(tool => tool.name === 'wiki-catalog');
  if (!catalog) return matches;
  const { parameters } = await tools.describe(catalog.name);
  if (!parameters?.properties?.root) return parameters;
  const browse = async args => {
    const page = await tools.call(catalog.name, args);
    return typeof page === 'string' ? JSON.parse(page) : page;
  };
  const groups = await browse({});
  const board = groups.items.find(group => group.root === '$:/plugins/linonetwo/board');
  return board ? await browse(board.next) : groups;
};
```

**`root` selects a group, `title` identifies an entry, and `name` calls a JS tool.** Each group has a `type` (`plugin` or `local`), `root`, `count`, `introductions` and ready-to-use `next` arguments. For example, the local group's `next` is `{ operation: 'browse', root: 'local' }`. Only groups with visible entries appear. Don't infer a plugin from a title prefix.

| Goal | Example arguments to `wiki-catalog` |
| --- | --- |
| List plugin and local groups. The operation defaults to `browse` | `{}` |
| Expand a group to see roles, titles, descriptions and languages | `{ root: 'local' }` or `{ root: '$:/plugins/linonetwo/board' }` |
| Search titles, names, captions, descriptions and introductions across groups | `{ operation: 'search', query: 'picnic' }` |
| Search one group, including readable bodies | `{ operation: 'search', root: 'local', query: 'picnic', fullText: true, limit: 10 }` |
| Read one entry, with the query's `filter` separate | `{ operation: 'read', root: '$:/plugins/linonetwo/board', title: '$:/plugins/linonetwo/board/DataSource' }` |

`search` requires a nonblank `query` and is the only operation that accepts `fullText`. `read` requires an exact `title` and rejects pagination. Both accept an optional `root` to restrict the lookup to that group. `browse`, `search` and `wiki-run-query` default to 25 items per page (`limit`: 1–100). Keep the other arguments and pass `nextOffset` as `offset` until no `nextOffset` remains.

**Same language, different scopes.** For `calendar`, `missedByLanguage.en` might be 3 in `tools.search` and 5 in `wiki-catalog`. The former counts authorized searchable tools for this turn; the latter counts entries in the catalog scope, including documentation but not groups. Both use the source language, not the query language, with `und` for unknown languages. `total` counts all matches. `missed` counts only nonmatches, never hits on other pages.

`text/plain` passes through unchanged; trusted WikiText can render to plain text. A widget-only action may have no readable text.

Browsing, searching and reading do not execute the published queries or actions. When the description is sufficient and the tool is authorized, skip `read` and run the native TW filter with `await tools.call('wiki-run-query', { title: '$:/plugins/linonetwo/board/DataSource', offset: 0, limit: 10 })`. It returns titles, not the card objects from `board_list`. Paste the board filter into TW's advanced filter search. It should return three titles before and after a status change:

```text
[all[tiddlers+shadows]prefix[$:/plugins/linonetwo/board/Card/]tag[$:/plugins/linonetwo/board/Card]sort[title]]
```

For an entry containing action widgets, `wiki-run-action` invokes the original WikiText by full title. Every value in `variables` must be a string. Prose about a tool does not invoke that tool. See the [in-memory Wiki example with a verified write](./embed.md#wiki-host). The board's `board_set_status` is a Desktop tool with its own parameters, templates and approval, as shown below.

### Paging a parameterized DataSource

Suppose `parameters` requires a string `category` and `filter` is `[tag<category>sort[title]]`. Pass the arguments shown by `tools.describe` directly to the discovered query tool (`name`). With 32 matching titles the default first page has 25 and `nextOffset: 25`; the second has 7.

```js
async function listEvents(tools, name) {
  const titles = [];
  let offset = 0;
  do {
    const page = await tools.call(name, { category: 'Event', offset });
    titles.push(...page.items);
    offset = page.nextOffset;
  } while (offset != null);
  return titles;
}
```

If a plugin declares `offset` or `limit`, that name is a plugin variable on direct calls. To page independently, use `wiki-run-query` with `source.tiddlerTitle` as `title` and all plugin arguments in `variables`. For another query that also declares a string `limit`, request page two like this (only the top-level controls page the results):

```js
await tools.call('wiki-run-query', {
  title, variables: { category: 'Event', limit: '50' }, offset: 25, limit: 25,
});
```

## Tool: where code runs and what it can change

### JavaScript: the module is the tool

The board's `tools/list.js` and `tools/list.js.meta` form **one tiddler**. Put these fields in `list.js.meta`. Do not create a second `Tools/List` tiddler or point a `module` field at the script:

```text
title: $:/plugins/linonetwo/board/list.js
type: application/javascript
module-type: ai-tool
tags: $:/tags/AI/Tool
name: board_list
description: Read the three picnic cards from this Wiki. Returns {cards:[{id,caption,assignee,status}]}.
language: en
parameters: {"type":"object","properties":{},"additionalProperties":false}
```

`list.js` exports `exports.execute = (args, { $tw, workspaceId, signal }) => …`. It checks for cancellation, reads three cards with `$tw.wiki.getTiddler()` and returns `{result:{cards}}`. Core projects the inner `{cards}` for the result template. TW registers modules at boot, so restart after edits. Use a unique name of 1–64 ASCII letters, digits, underscores or hyphens. `parameters` is a JSON Schema string with root `type: "object"`.

### Desktop: fixed actions and MJS scripts

Desktop also supports `kind: action` and `kind: mjs`. These keep their own declarations and execution locations; they are not `ai-tool` modules. The example in `tools/SetStatus.tid` only allows a status change on a specified card:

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
| `mjs` / `client` | The declaration body is a self-contained `export default async ({ input, tools }) => …`. The receiving Desktop host uses `runScript` in a dedicated Worker, not the browser view. There is no direct `$tw`. Use `await tools.tree()` for child groups and counts, then `await tools.tree(root)` for summaries. `await tools.call(name, args)` can only invoke authorized children |

`tools/Highlight.tid` declares `kind: action`, `location: client` and accepts only `map`, `signs` or `water` as `id`. `HighlightAction.tid` sets `$:/temp/linonetwo/board/highlight` from `<<arg-id>>`. `HighlightResult.tid` reads it back. Desktop sends the request through `wikiOperationInBrowser` only after consent, revision checks and argument validation. Before writing, the view checks its workspace, the declaration and the origin and content of both templates. A missing or out-of-sync view fails the call. There is no fallback to the active tab or server. Changing the execution location changes the revision and requires fresh approval.

`board_summary` also uses `client`. Its `kind: mjs` runs in a dedicated Worker on the Wiki host. It can compute from `{cards}` alone, or accept `{}` to read the cards when `board_list` is in its child catalog. This is a fixed script supplied by the plugin author. In contrast, [the model calls `run-tool-script`](./workflows.md) to orchestrate the current turn's tools on the executor.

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
