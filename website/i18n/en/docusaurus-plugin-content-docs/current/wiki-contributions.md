---
title: Wiki contributions and workflow hooks
sidebar_label: Plugins and workflow hooks
---

If an assistant gives a final answer after a tool failed, you can ask it to double-check the answer once before ending the turn. The two TiddlyWiki (TW) tiddlers below do this without changing the workflow, installing a board or exposing a new tool to the model.

**Current implementation:** Core provides the invocation protocol. Each MJS workflow can declare its own versioned contribution points. Desktop discovers matching handlers in the running Wiki. The built-in workflow `builtin:agent-tool-loop/default` declares `agent.beforeTurnEnd@1`. A CLI with paired hook support can run the workflow while the handler stays on the originating Desktop. The last section covers proposed workspace and replica policies.

**Embedded hosts** can connect a live TW instance to `WorkflowContext` with [`createWikiHost` from `@memeloop/tiddlywiki`](./embed.md#wiki-host). With `access: 'trusted'`, `resolveWorkflowHookHandlers` supplies handlers for the points declared for this run. `read` supplies none. The hook below still uses `ai-entry` to point to an `ai-hook` module. Only [JavaScript tools](./wiki.md#wiki-directory) put their tool declaration directly on the `ai-tool` module.

## Add a reminder to the default workflow

Save two tiddlers in a writable primary Wiki you use for testing. The first declares the handler. Leave its body empty. `ai-entry` is the exact title of the second tiddler, not a file path, package name or script.

```text
title: $:/plugins/example/review/CheckFailures
tags: $:/tags/AI/Hook
ai-hook: agent.beforeTurnEnd@1
ai-entry: $:/plugins/example/review/check.js
```

The second is a TW JavaScript module. This is the complete `check.js` in a plugin directory. In the tiddler editor, enter the three header fields separately and start the body at `exports.execute`.

```js
/*\
title: $:/plugins/example/review/check.js
type: application/javascript
module-type: ai-hook
\*/
exports.execute = function ({ tools }) {
  if (!tools.some(tool => tool.failed > 0)) return;
  return {
    action: 'continue',
    prompt: 'A tool failed this turn. Check whether it affects the conclusion and correct the answer if needed. Do not retry writes automatically.',
  };
};
```

1. Restart the Wiki so TW registers the module. Bind an active, saved conversation to this Wiki, choose local execution and use a Persona with the built-in default workflow. The minimal MJS in the [picnic board guide](./wiki.md) does not call this hook.
2. Send a message that needs no tools. If prompted, review the workspace, calling device, handler title, point and revision. Consent comes **before** running the handler, even if it returns no reminder.
3. In a test environment, have a tool with no side effects return an error, then let the assistant answer normally. Inspect the next model request in the same turn: a review prompt should follow the original answer. A run that fails or is cancelled without producing a final reply does not take this path.

The first argument looks like `{"tools":[{"name":"lookup","succeeded":2,"failed":1}]}`. `tools` counts recorded tool results by name for this turn, including script child calls. It is **not** a callable tool catalog. With no calls, the array is empty. It contains no arguments, result bodies, chat history or availability flags. A success count does not prove a particular item was written or synced. A plugin can decide which tools matter to its project without coupling the workflow to a project type.

## How the single reminder works

The workflow exports `contributionPoints` and explicitly calls `ctx.hooks.call('agent.beforeTurnEnd@1', { tools: ctx.toolActivity() })`. Tagging a tiddler cannot change the control flow of another MJS workflow.

- **Trigger:** The default workflow checks once when an iteration returns `stop` with a `finalMessageId` and the turn has not been cancelled. It does not check after every tool batch. Handlers run in TW tag-list order. No return value passes control to the next handler. The first valid `{ action: 'continue', prompt: 'nonblank text' }` ends this `bail` call. With no suggestion, the turn ends normally.
- **Record:** Before invoking handlers, Core derives a message ID from the original `turnId` and point name. It checks IDs consumed during this run and, when storage supports lookup, previously saved messages. An existing record skips the call. The reminder is an `agent` step in the original turn. Its `metadata.workflowInput` identifies the contribution point. It neither starts another user turn nor replaces the earlier answer or tool call/result pairs.
- **Model request:** Inspect the actual continuation request. The reminder should contain only `{ role: 'user', content: 'Reminder text' }`. The `user` role is how the model accepts this input, not an indication that the user wrote it. Do not mark the reminder `hidden: true`. Never send `hidden` or `metadata.workflowInput` to the provider.
- **Limit:** All handlers at this point share one reminder per turn. The continuation may make several model or tool calls, but the workflow does not review it again. Deduplication applies to the reminder message, not arbitrary plugin side effects. Return advice only; writes still need normal tool authorization.

## Origin, consent and data boundaries

**Local execution.** Desktop discovers handlers in the running, writable primary Wiki bound to the conversation. It neither wakes sleeping workspaces nor follows the active tab. Drafts, unregistered modules and code that differs from the boot-time source are excluded. Handlers are bound for the turn. Invocation rechecks the workspace, conversation, executor and revision. The revision covers the origins of the declaration and module, the point and the module body. Even an identical local override of a shadow can invalidate prior consent. Restart the Wiki after editing the module and begin a new turn.

**Paired execution.** Start the turn on the Desktop that owns the Wiki and select a trusted, paired CLI in ordinary mode as executor. The CLI identifies the owner from the run's `requestPeerId`. The owner checks device authorization, the conversation's selected executor and the still-running, uncancelled request. Discovery exchanges handler titles, points and revisions. Invocation also carries conversation, run and call IDs, the expected revision and input. The response encodes `pass` or `value`. The handler module never goes to the CLI. Pairing does not grant access to arbitrary Wikis.

**Code and data.** TW calls `exports.execute({ tools }, { $tw, workspaceId, signal })`. The second argument is local to the owner and does not cross RPC. Modules can access the real Wiki. Install trusted code only and honor `signal` during async operations. Cancellation cannot undo writes. Returned reminders enter persistent history and model requests. Keep credentials, private text and unchecked tool output out of reminders.

**Prompts.** A reminder is distinct from the [Persona prompt tree](./workflows.md) and [plugin guides](./wiki.md). It goes into history. Preview does not run the end-of-turn hook. Do not repeat the reminder in every system prompt.

With [script discovery](./workflows.md#wiki-script) active in the default workflow, the request preview lists only `run-tool-script` under `tools`. Even if `capabilities.promptTemplate` includes `toolGuides`, that segment stays empty. Use `(await tools.search('wiki')).items` to find tools, `await tools.describe('wiki-catalog')` for its parameters and any attached introductions, and `await tools.call('wiki-catalog', {})` to list groups. Pass a group's `next` to the same tool to expand it. Catalog changes do not rewrite the request prefix. Here `tools` is the script API. The hook's `tools` array above contains counts and cannot make calls.

In native mode, `['persona', 'toolGuides']` places authorized guides after the persona template and examples, before conversation history. Use `['toolGuides', 'persona']` to put the guides before examples, or `['persona']` to omit guides while retaining tool permissions. Include `persona` exactly once and each other segment at most once. System messages and compaction memory always come first. Guides remain attributed `user` quotations regardless of position.

### Inspect a model request in the prompt editor

On hosts with request inspection, open **+ → Preview prompts** in a conversation. The available options depend on both the viewer and executor versions. Previewing the next request does not imply access to the last one.

- **Next request** compiles the template, history and draft currently available on the executor. Preview is read-only. If sending triggers compaction, the model receives the compacted history. Tools and guides authorized only for a live remote run become known when that run starts.
- **Last request** shows the last input handed to the model adapter, including the selected model, messages, tool definitions and tool choice. Editing a template or draft leaves this snapshot intact. HTTP headers, credentials and provider cache statistics live outside this view.

Use the tree to find a source and the message view to see model order. For instance, a `user` role can also carry a workspace reference or a workflow reminder. Raw details load in chunks. An open inspection stays on the original executor even if the conversation moves; opening it again resolves the new target. Each executor keeps only the latest snapshot per conversation in memory: three recent conversations by default on Desktop and CLI, one on mobile. After a restart, capture begins with the next dispatch.

For an embedded application, ask the `runtime` executing this conversation for a preview. It uses installed tool schemas, plugins and workflow capabilities, and reads history without submitting the draft. `prepared.request` is the model adapter input. `prepared.provenance` describes each message in the same order.

```ts
import type { MemeLoopRuntime } from 'memeloop';

export async function preview(runtime: MemeLoopRuntime, conversationId: string, draft: string, signal: AbortSignal) {
  const { prepared } = await runtime.preparePromptPreview({ conversationId, inputText: draft, signal });
  return prepared;
}
```

## Use a local Wiki on a CLI server

Use `memeloop-cli@0.10.0` on Node.js 24+. Put the **parent directory** of an existing Wiki in the CLI's `memeloop-cli.yaml`:

```yaml
wikiPath: /srv/wikis
wikiAccess: read
```

This example reads `/srv/wikis/default/tiddlywiki.info`. An unconfigured CLI does not create a background Wiki. Only load Wikis from trusted sources: `read` does not sandbox TW startup code.

CLI note tools use an explicit `workspaceId`, then this conversation's selection on that device, then the device default. `wiki-list` lists known Wikis; `tiddler-list` lists entries. Reads of an uninitialized default return an empty collection. The first `tiddler-put` creates it. Pass an absolute project Wiki folder to `wiki-create` to initialize it or reuse an existing `tiddlywiki.info`. Pass the returned `workspaceId` unchanged as `wiki` to `conversation-update`, or pass `null` to reset. IDs are local to their device. Selecting a note workspace does not switch the plugin catalog.

- `read`: `wiki-catalog` appears when there are visible contributions. For local sessions the CLI also supplies ordinary tools such as `tiddler-search` (keyword), `tiddler-read`, `tiddler-list`, `tiddler-backlinks`, `tiddler-recent` and `wiki-list`. A skill is an ordinary note: `await tools.call('tiddler-read', { title: 'Skills/Notes' })`.
- `trusted`: published entries can also supply `wiki-run-query`, `wiki-run-action`, JS tools and workflow hooks. The CLI supports `tiddler-put`, plus `tiddler-patch` and `wiki-list-plugins` when implemented. Check discovery and permissions for the current turn. [Other embedded hosts](./embed.md#wiki-tools) supply their own ordinary note tools.

After configuring a model, substitute the title of an existing tiddler to try a one-shot request. `--print` writes the agent's visible answer to stdout without treating tool arguments or receipts as replies.

```sh
memeloop chat --print --prompt "Read the ordinary tiddler Skills/Notes and summarize its instructions."
```

When executing for a paired client, the CLI resolves tools and hooks for the requester of that run. It does not substitute the server's own Wiki if the remote owner is unavailable. A web application can use the [Node adapter and session bridge](./embed.md#session-bridge) without the CLI.

## Core dispatch rules

Custom workflows can declare other versioned points, but the host must supply matching handlers. Each declaration specifies `mode`, `input` and `output` JSON Schemas, and `onError`. Calling an undeclared point throws. With no handlers, only `waterfall` returns the input. The other modes return `undefined`.

| Mode | When a handler returns a valid value |
| --- | --- |
| `series` | Validate the result and continue in order. The call returns `undefined`. |
| `waterfall` | Pass the replacement to the next handler and return the last valid value. |
| `bail` | Return immediately to the workflow, which decides whether to continue the turn. |

With handlers present, Core validates the input and passes detached JSON snapshots. Only `undefined` means pass. The output schema applies to `false`, `0`, empty strings and `null` too. The default point uses `report`: an exception or invalid result produces a diagnostic and the next handler gets a chance. `fail` throws back to the workflow. `report` does not swallow invalid input or cancellation. Keep mandatory permission checks in the host; an optional handler may be absent.

## Planned: project replicas and workflow distribution

**The following sections describe design goals, not current routing or availability guarantees.** Paired execution relies on the authorized origin for the run. It does not automatically switch replicas when the origin goes offline or deploy the selected Wiki workflow source to another device.

### Start with the running instances

Suppose you read a chat on your phone, the Project Wiki on Windows holds your board, and the MWC CLI runs the agent. Each role answers a different question:

| Role | Selected by | Responsibility |
| --- | --- | --- |
| Executor | Conversation execution target | Run the chosen MJS workflow, call models, use node-local tools and record run status |
| Project Wiki | Logical workspace bound to the conversation and its authorized replicas | Supply tools, guides, providers, workflows and handlers from a running TW instance |
| Viewer | Each view displaying the conversation | Show the same history; inside a Wiki, use that view's Wiki for UI contributions |

These are roles. **Users choose only the executor and workspace.** One device can play all three roles. A relay only transports traffic. Opening a second view, switching to a phone or changing the network path preserves the bindings.

| Where you read the chat | UI | Where MWC calls `board_set_status` |
| --- | --- | --- |
| Native phone chat, Wiki closed | Shared chat UI | Windows Project Wiki |
| Native phone chat, another Wiki running | Same | Same |
| Sidebar of another phone Wiki | Local slots, buttons and renderers | Same; a local UI button may separately act on the phone view |
| Turn initiated on the phone with the same project's Wiki loaded | Native chat or project Wiki sidebar | Prefer that live, writable replica with the board tool |
| Two simultaneous viewers | Each renders independently | A single call updates the board once |
| Windows only relays; the conversation uses MWC's Wiki | Depends on the view | MWC's Wiki |

“Open this note here” is a viewer action. “Update this project card” is a conversation tool. Tools requiring a real page bind to **a specific view of the selected Wiki**, as with the existing `location: client`. If the view closes, report it as closed. Reuse conversation and run authorization for RPC. A relay, matching directory names or matching Git URLs alone cannot establish that two Wikis are interchangeable.

### Two purposes, one workspace picker

**Pick a project, not a writer.** Resolve destinations in the host and label tools with the purpose and Wiki name. The model uses bound tools instead of guessing device IDs.

- **Project content** includes requested notes, boards and deliverables. Save the logical workspace ID, preferred replica and explicit choices with the conversation. Honor an explicit device pin. For a user turn, prefer the active replica of that project on the initiating device. Scheduled tasks start with the conversation's preferred replica. Passive viewing, opening another Wiki and transport changes leave in-flight calls alone.
- **Executor memory** uses an explicitly enabled and authorized local memory Wiki. The default prompt guides the agent to search first, write small evidence-backed notes on decisions and open questions, and organize them with `[[links]]`, tags and backlinks. Before compaction keep a short entry note and next steps. Resume by following relevant links. Use only available tools. Private memory and project boards have separate tools even when both refer to the same Wiki.
- **View actions** affect only the current viewer. Native phone chat retains the bound project even when another Wiki is open. Reuse the existing workspace picker to change projects; show replica status in workspace details.

#### Writes and offline behavior

Choose one writer per operation. Only project data tools explicitly supporting replica writes may switch targets. Device-specific tools, view actions and handlers stay at their origin. Verify logical workspace identity and the sync relationship of Git clones. Require matching plugin capability, authorization, target card and expected revision before selecting a replica.

1. **Known offline before dispatch**: when the phone Wiki is unloaded, asleep or confirmed offline before accepting the request, check the preferred replica, then the executor's same-project replica. If none qualifies, request that the project Wiki be opened and keep progress available for user retry. Report a permission denial directly.
2. **Dispatched, receipt lost**: retain the operation ID. Query the original receipt or read the target version. Show “Awaiting confirmation” for an unknown outcome. A local receipt only deduplicates locally. Retrying on another replica requires shared idempotency records or proof of non-execution. Blind timeout retries risk duplicate effects.
3. **Committed**: record replica, tiddler and version and return the result to viewers. The phone can show tool results immediately; files arrive through normal sync. Distinguish “Written on Windows” from “Synced to phone”.

Git can merge changes in separate files but concurrent edits to the same card can conflict. Use one tiddler per card, independent progress tiddlers named by operation ID, and query-based board views. Check the previous revision before changing status; reread on conflict. Avoid rewriting the whole board or a shared list on each update.

### Use live Wikis only

1. **Install once.** Use TW plugins via the Wiki plugin manager or `tw-cpl` on servers. TW owns directory and tiddler loading, shadow overrides, disabling, ordering and refresh. Query effective tiddlers in a running instance. Retire separate plugin scanning, manifest indexes and background preloading. npm still distributes the SDK.
2. **Default workspace is a general preference.** Use the first primary Wiki created on Desktop. On migration, choose the first primary Wiki in list order once and save its stable ID. Mobile reuses `defaultWorkspaceId`. Label the remote device's default in discovery and let the user choose whether to make it the local default after sync. CLI may select a local Wiki; compute-only nodes can run built-in workflows.
3. **One project per conversation.** At creation prefer the explicit choice or originating Wiki, then the local default. An explicit “No workspace” wins. Save the project with the conversation. Changes to defaults apply to future choices. Changing executors retains the project and rechecks connectivity and permissions. Resolve memory on the executor.
4. **Live contributions only.** At turn start query live TW instances of the bound project. A sleeping, closed or unloaded replica contributes nothing. When all replicas sleep, retain the binding and show only host capabilities. Discover contributions again on a subsequent turn after the user opens the Wiki. Mobile needs neither a persistent Node process, a hidden Wiki nor a second file parser.
5. **Keep each turn consistent.** Pin the selected workflow version, tool descriptions and handler identities for this turn. Verify origin and version on use. Stop dispatching to a closed Wiki; use existing cancellation and receipts for in-flight calls. Identify the Wiki to open when a required capability is missing. Let users choose a replacement workflow. Rediscover optional contributions on the next turn. Show historical results from saved content.

Desktop, Mobile and CLI follow the same rules. Browser UI lives with its page. TW JS modules follow TW startup and reload rules; WikiText slots refresh with the view. Closing a viewer's Wiki removes its local contributions. If that Wiki also supplies the conversation, the remote executor loses access to those contributions too.

### Separate workflows from handlers

**The execution menu lists executors only.** The workflow menu identifies the source of each compatible workflow from the executor and conversation Wiki. Initially support two paths:

- Select built-ins and workflows already supplied by a running Wiki on the executor by ID and version. To use that Wiki's behavioral contributions, bind it to the conversation.
- When choosing a portable MJS from the bound Wiki, authorize and send just that self-contained workflow's source and version for the turn. It uses tools via `ctx`. Scripts requiring `$tw`, DOM, local paths or platform modules stay on a compatible host. An admitted workflow finishes its turn; recheck the source for the next turn.

Other plugin code stays in its Wiki. For a Windows screenshot handler, MWC sends the declared input to Windows, which runs the handler and returns the result. To work with MWC files use the executor's file tools. Bind platform operations through tools, rather than adding `portable`, `client` or “current device” as execution targets. Omit package pushes, remote installation, cross-device script caches and offline replay.

## Action receipts

`invoked: true` from `wiki-run-action` confirms dispatch only. Send one synchronous native TW message inside the branch that ran:

```text
<$action-createtiddler $basetitle="Note" text="Hello">
  <$action-sendmessage $message="tm-ai-action-result" status="success" message="Saved" createdTitle=<<createTiddler-title>>/>
</$action-createtiddler>
```

A failure branch can instead send `<$action-sendmessage $message="tm-ai-action-result" status="failure" message="Missing input"/>`. `outcome` is self-reported `success` or `failure`, with optional `message` (up to 1024 UTF-16 units) and `createdTitle` (nonblank, up to 256 units). Missing, duplicate, malformed or oversized reports yield `unknown`. `title` still names the action. Read back `createdTitle` and check the fields, or query by business key if absent, before retrying.

## Tiered search and CLI handoff

Start with `tools.search(query)` for tool names and descriptions. Search entry metadata with `wiki-catalog` (`operation: "search"`), then add `fullText: true` for readable docs, not JS source. Read each page’s `.items`. If `nextOffset` is present, pass it as `offset` with the same query and filters. For `tools.search`, pass pagination options as the second argument.

With `noteHandoff: true`, the CLI can use the conversation's writable Wiki or an explicit `knowledgeWorkspaceId`. The workflow records the verified entry and the ID of the Wiki that returned it. If required tools or a verified entry are missing, normal compaction applies. Inspect `.tiddlers` from `tiddler-recent` for recently modified titles and verify them with `tiddler-read`. Connect notes with `[[links]]`; no new tags are needed.
