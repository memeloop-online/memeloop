---
title: "Design: Wiki contributions and workflow hooks"
sidebar_label: Plugin and workflow design
---

**Status: refactoring plan.** The fields, calls and cross-device behavior below are design targets. See the [picnic board guide](./wiki.md) for shipped features.

## Start with the running instances

Suppose you read a chat on your phone, the Project Wiki on Windows holds your board, and the MWC CLI runs the agent. Each role answers a different question:

| Role | Selected by | Responsibility |
| --- | --- | --- |
| Executor | Conversation execution target | Run the chosen MJS loop, call models, use node-local tools and record run status |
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

## Two purposes, one workspace picker

**Pick a project, not a writer.** Resolve destinations in the host and label tools with the purpose and Wiki name. The model uses bound tools instead of guessing device IDs.

- **Project content** includes requested notes, boards and deliverables. Save the logical workspace ID, preferred replica and explicit choices with the conversation. Honor an explicit device pin. For a user turn, prefer the active replica of that project on the initiating device. Scheduled tasks start with the conversation's preferred replica. Passive viewing, opening another Wiki and transport changes leave in-flight calls alone.
- **Executor memory** uses an explicitly enabled and authorized local memory Wiki. The default prompt guides the agent to search first, write small evidence-backed notes on decisions and open questions, and organize them with `[[links]]`, tags and backlinks. Before compaction keep a short entry note and next steps. Resume by following relevant links. Use only available tools. Private memory and project boards have separate tools even when both refer to the same Wiki.
- **View actions** affect only the current viewer. Native phone chat retains the bound project even when another Wiki is open. Reuse the existing workspace picker to change projects; show replica status in workspace details.

### Writes and offline behavior

Choose one writer per operation. Only project data tools explicitly supporting replica writes may switch targets. Device-specific tools, view actions and handlers stay at their origin. Verify logical workspace identity and the sync relationship of Git clones. Require matching plugin capability, authorization, target card and expected revision before selecting a replica.

1. **Known offline before dispatch**: when the phone Wiki is unloaded, asleep or confirmed offline before accepting the request, check the preferred replica, then the executor's same-project replica. If none qualifies, request that the project Wiki be opened and keep progress available for user retry. Report a permission denial directly.
2. **Dispatched, receipt lost**: retain the operation ID. Query the original receipt or read the target version. Show “Awaiting confirmation” for an unknown outcome. A local receipt only deduplicates locally. Retrying on another replica requires shared idempotency records or proof of non-execution. Blind timeout retries risk duplicate effects.
3. **Committed**: record replica, tiddler and version and return the result to viewers. The phone can show tool results immediately; files arrive through normal sync. Distinguish “Written on Windows” from “Synced to phone”.

Git can merge changes in separate files but concurrent edits to the same card can conflict. Use one tiddler per card, independent progress tiddlers named by operation ID, and query-based board views. Check the previous revision before changing status; reread on conflict. Avoid rewriting the whole board or a shared list on each update.

## Use live Wikis only

1. **Install once.** Use TW plugins via the Wiki plugin manager or `tw-cpl` on servers. TW owns directory and tiddler loading, shadow overrides, disabling, ordering and refresh. Query effective tiddlers in a running instance. Retire separate plugin scanning, manifest indexes and background preloading. npm still distributes the SDK.
2. **Default workspace is a general preference.** Use the first primary Wiki created on Desktop. On migration, choose the first primary Wiki in list order once and save its stable ID. Mobile reuses `defaultWorkspaceId`. Label the remote device's default in discovery and let the user choose whether to make it the local default after sync. CLI may select a local Wiki; compute-only nodes can run built-in workflows.
3. **One project per conversation.** At creation prefer the explicit choice or originating Wiki, then the local default. An explicit “No workspace” wins. Save the project with the conversation. Changes to defaults apply to future choices. Changing executors retains the project and rechecks connectivity and permissions. Resolve memory on the executor.
4. **Live contributions only.** At turn start query live TW instances of the bound project. A sleeping, closed or unloaded replica contributes nothing. When all replicas sleep, retain the binding and show only host capabilities. Discover contributions again on a subsequent turn after the user opens the Wiki. Mobile needs neither a persistent Node process, a hidden Wiki nor a second file parser.
5. **Keep each turn consistent.** Pin the selected workflow version, tool descriptions and handler identities for this turn. Verify origin and version on use. Stop dispatching to a closed Wiki; use existing cancellation and receipts for in-flight calls. Identify the Wiki to open when a required capability is missing. Let users choose a replacement workflow. Rediscover optional contributions on the next turn. Show historical results from saved content.

Desktop, Mobile and CLI follow the same rules. Browser UI lives with its page. TW JS modules follow TW startup and reload rules; WikiText slots refresh with the view. Closing a viewer's Wiki removes its local contributions. If that Wiki also supplies the conversation, the remote executor loses access to those contributions too.

## Separate workflows from handlers

**The execution menu lists executors only.** The workflow menu identifies the source of each compatible workflow from the executor and conversation Wiki. Initially support two paths:

- Select built-ins and workflows already supplied by a running Wiki on the executor by ID and version. To use that Wiki's behavioral contributions, bind it to the conversation.
- When choosing a portable MJS from the bound Wiki, authorize and send just that self-contained workflow's source and version for the turn. It uses tools via `ctx`. Scripts requiring `$tw`, DOM, local paths or platform modules stay on a compatible host. An admitted workflow finishes its turn; recheck the source for the next turn.

Other plugin code stays in its Wiki. For a Windows screenshot handler, MWC sends the declared input to Windows, which runs the handler and returns the result. To work with MWC files use the executor's file tools. Bind platform operations through tools, rather than adding `portable`, `client` or “current device” as execution targets. Omit package pushes, remote installation, cross-device script caches and offline replay.

## Declaration, invocation and return

Compare [VS Code contribution points](https://code.visualstudio.com/api/references/contribution-points) with [agent hooks](https://code.visualstudio.com/docs/copilot/customization/hooks). The former describe what can be declared, the latter when code runs. Treating a hook as a contribution point with one TW declaration mechanism is a choice of this protocol:

- A **contribution point** is an interface declared by the host or workflow. Specify a stable name, version, invocation mode, input/output shapes and error behavior.
- A **contribution** is the actual tool, button or function supplied by a plugin. TW tags and fields express the declaration.
- A **hook** is a callable contribution point. A workflow chooses when to invoke it. A **handler** is a function responding to that call. A declaration alone triggers nothing.

The host provides contribution points for UI, workflow discovery, tools, prompts and model providers. Core dispatches calls, enforces permissions, propagates cancellation and records results and run state. Workflows own model requests, compaction, goals and tool batches. Official MJS workflows supply reusable standard hook definitions. Other workflows may adopt a subset or declare namespaced hooks. Match only names and compatible versions declared by the selected workflow.

### Results and control flow

Borrow the serial semantics of [Tapable](https://github.com/webpack/tapable#hook-types). One async entry point, `ctx.hooks.call`, uses the declared mode. Respect TW list order locally and across RPC.

| Mode | Handling results | Example |
| --- | --- | --- |
| `series` | Await every handler and collect diagnostics | Refresh a board after a tool batch |
| `waterfall` | Pass each replacement to the next handler; return the final value | Augment the current model input |
| `bail` | End this hook call at the first explicit result | Decide whether to request confirmation |

An omitted local return means continue. Encode it as `pass` across RPC; encode an explicit result as `value`. Preserve `false`, `0`, empty strings and permitted `null`. With zero handlers, `series` completes, `waterfall` returns the input and `bail` passes. Send only declared data. Preserve model history prefixes and complete tool call/result pairs.

This research workflow example is **proposed API**, not runnable today. The workflow declares and invokes the hook:

```js
export const contributionPoints = {
  'research.beforePublish@1': {
    mode: 'bail',
    input: { type: 'object', required: ['sourceCount'], properties: { sourceCount: { type: 'integer' } } },
    output: { type: 'object', required: ['action'], properties: { action: { enum: ['ask', 'stop'] } } },
    onError: 'fail',
  },
};

// Called before publication. The workflow supplies its own actions.
async function publishReport(ctx, sourceCount, actions) {
  const decision = await ctx.hooks.call('research.beforePublish@1', { sourceCount });
  if (decision?.action === 'ask') return actions.requestConfirmation();
  if (decision?.action === 'stop') return actions.finishTurn();
  return actions.publish();
}
```

A Wiki plugin contributes a handler:

```text
title: $:/plugins/example/citations/Check
tags: $:/tags/AI/Hook
ai-hook: research.beforePublish@1
ai-entry: $:/plugins/example/citations/check.mjs
```

```js
export default async function check({ sourceCount }) {
  if (sourceCount === 0) return { action: 'ask' };
}
```

`bail` ends only the handler chain. MJS can continue, request confirmation or finish the turn normally. Here missing citations prompt confirmation; an exception stops publication. Mandatory checks belong in the workflow or host because plugins can be absent when their Wiki is closed.

Handlers signal failure with `throw`. Record plugin, point, phase and a brief reason; send structured errors over RPC. `fail` ends the turn with a visible reason. `report` records the issue and continues with the last valid value. Apply the same rule to invalid results, a selected handler's source closing and changed versions. User cancellation takes priority. Propagate `AbortSignal` through handlers and RPC. Enforce host permissions independently of handler results.

### Fields and a board reminder

Keep `$:/tags/AI/` and prefix new protocol fields with lowercase `ai-`, e.g. `ai-hook` and `ai-entry`. Keep standard TW fields such as `title`, `tags`, `type`, `text`, `list-before` and `list-after`. Existing tool and workflow declarations use the [current format](./wiki.md). Migrate custom fields with readers, examples and docs together, preserving community-standard fields.

```text
title: $:/plugins/example/board/ReviewProgress
tags: $:/tags/AI/Hook
ai-hook: agent.beforeTurnEnd@1
ai-entry: $:/plugins/example/board/review.mjs
```

The agent maintains the board. The handler only suggests a reminder. The default MJS calls this `bail` hook after the final complete tool batch is persisted and before ending the turn. Supply board availability and a summary of tool outcomes including script child calls. Count only confirmed writes to the target board. Resolve pending receipts first. Skip this check on cancellation, failure and the reminder continuation.

```js
export default function review({ boardAvailable, boardWrite }) {
  if (boardAvailable && boardWrite === 'none') {
    return { action: 'continue', prompt: 'Is there meaningful project progress this turn? Update the board if so, otherwise finish.' };
  }
}
```

Accept at most one board reminder per user turn. Key the record by root turn ID and target board identity, recording the contribution point and handler title. Persist consumption and reminder text together before appending the reminder to the next request tail. Reuse the record on recovery, retry and sync. Skip that reminder while retaining other handlers. A new user message begins a fresh turn. Treat the reminder as workflow input and preserve original user messages and paired tool history.

## Implementation and acceptance

1. Unify default workspace selection and live queries through TW modules and tiddlers. Migrate CLI file plugin users before retiring `memeloop-plugin.json` and directory scanning. Preserve programmatic tool injection for hosts.
2. Route public behavior from `HookRegistry` and prompt `HookSlot` through one Promise API. Keep execution checks such as `PreToolUse` on script child calls. CLI terminal UI callbacks remain internal. Share plain async functions across mobile and server; use Tapable as a semantic reference.
3. Run the same local and RPC tests for order, empty returns, `false`, transformations, early return, thrown errors, cancellation and duplicate requests. Assert one result for the workflow and one side effect per handler invocation.
4. Exercise installation, disabling, overrides, refresh, sleep and wake with real TW. Then run on MWC with a Windows conversation Wiki and phone viewer. Cover native chat, sidebar, simultaneous views, backgrounding the phone, Windows as relay and closing the bound Wiki. Compare executor identity, tool origin and board write counts across view changes.
5. Check routing when offline before dispatch, when a receipt is lost, when access is denied and when the card revision changes. Count actual writes on a same-project replica, an unrelated Wiki and executor memory. In a file-backed CLI Wiki, write an entry note and a linked tiddler, restart and verify content, links and backlinks.
6. Check that successful board updates skip the reminder for both ordinary and nested script calls. When the board was untouched, simulate ignoring the reminder, retrying and recovering. Assert at most one board reminder per root turn and a stable history prefix.
