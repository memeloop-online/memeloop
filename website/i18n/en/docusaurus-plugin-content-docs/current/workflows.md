---
title: Workflows, subagents and artifacts
---

To change how an assistant critiques a report, edit the instructions in its Persona. To require two independent reviews before delivery, change the steps in the workflow. Several Personas can share one workflow. The host still controls file and device access.

## Create a reviewer from a built-in Persona

List presets with `getBuiltinPersonas()` or get an editable copy with `getBuiltinPersona(id)`. This reviewer keeps the general assistant's `workflow`, `builtin:agent-tool-loop/default`. It supplies a main prompt tree, a tree named `rules` and a context compaction threshold.

```ts
import { getBuiltinPersona, type AgentDefinition, type Persona } from "memeloop";

const base = getBuiltinPersona("memeloop:general-assistant");
if (!base?.workflow) throw new Error("Missing general assistant workflow");

const reviewer: Persona = {
  id: "team:reviewer",
  name: "Reviewer",
  description: "Check reports against their sources.",
  version: "1.0.0",
  workflow: base.workflow,
  contributions: {
    prompts: [
      {
        id: "review",
        role: "system",
        text: "Review the report.",
        children: [{ id: "scope", text: "\nFlag unsupported claims." }],
      },
    ],
    promptTrees: {
      rules: [{ id: "cite", role: "system", text: "Cite a source for each finding." }],
    },
    settings: { threshold: 0.8 },
  },
};

const definition: AgentDefinition = {
  ...reviewer,
  toolPolicy: { disabledTools: ["conversation-send"] },
};
```

A [Persona](pathname:///api/interfaces/index.Persona.html) requires only `id`, `name` and `description`. Set `workflow` to one MJS reference for an executable preset. A host can omit it when injecting a script or running no MJS. `version` and `contributions` are optional. In an override, omit a tree to inherit it or pass `[]` to clear it.

`AgentDefinition` extends the Persona with host fields. Here, the host disables sending messages. Sharing `reviewer` does not share that policy. Store text entered for a conversation in `workflowInputs`, alongside `toolPolicy` and `contributions`. Read and write the Persona and host definition directly.

`settings` holds strings, finite numbers or booleans for settings declared by the workflow. In MJS, `ctx.persona?.contributions?.settings?.threshold` reads the saved threshold, not a default resolved by the host. Editing this copy does not change the active Persona.

To supply this Persona through a [runtime plugin](https://github.com/memeloop-online/memeloop/blob/master/docs/PLUGINS.md#register-a-persona), declare `team:reviewer` in `manifest.exports.personas` and call `api.registerPersona(definition)` during activation. The host can check that required tools exist with [`resolvePersonaCapabilities`](pathname:///api/functions/index.resolvePersonaCapabilities.html). This check grants no permissions.

## Why are the review rules missing?

The default MJS sets `capabilities.promptTemplate` to `['persona', 'toolGuides']`, so saving `rules` alone does not include it in a request. To use it, declare this order in a custom MJS module and point the Persona's `workflow` at that module:

```js
export const capabilities = {
  promptTemplate: ["persona", "persona:rules", "toolGuides"],
};
```

1. `persona` selects `contributions.prompts` and must appear exactly once. The template is a tree of `PromptNode` objects with distinct IDs. A child without a `role` adds text to its parent message; a child with a `role` starts a separate message. Disabling a node skips its subtree.
2. `persona:rules` selects `contributions.promptTrees.rules`. A missing tree contributes nothing. Unselected trees are not appended.
3. `toolGuides` includes authorized guides in native mode. It stays empty during script discovery, where scripts look up guides on demand. No segment may appear twice.

The model request still puts all `system` messages first, including retained compaction summaries. A `system` rule therefore precedes any `user` examples in the main tree even though `persona:rules` comes second. Changing segment order does not change roles or tool permissions.

### Resume from a Wiki

The default workflow checks the estimated input budget before each request. At the threshold (85% by default), it appends summary instructions to the exact compiled prefix being replaced. Recent messages and tool receipts are excluded from the summary and retained verbatim. Manual compaction prefers the host's title model. Both store summaries in the conversation, never in the Wiki.

Enable `noteHandoff` to prompt the agent earlier. Set `knowledgeWorkspaceId` to specify a Wiki or omit it to use the conversation's default note tools. The agent searches, classifies and updates small linked notes, reusing current ones. It reads the entry back with `tiddler-read` and, once ready, ends that script with `return {resumeFrom: title}`. The workflow verifies the read result and title and uses the returned Wiki ID to resume without a separate summary request. Note maintenance and retrieval still cost tokens. If verification fails, normal compaction applies at the threshold without switching Wikis.

The general Persona has three conditional trees in `contributions.promptTrees`: `beforeContextReset` for organization, `afterContextReset` for recovery and `compaction` for summary priorities. They are not part of the stable request prefix. Plugins can add reminders at `agent.beforeContextReset@1`:

```js
exports.execute = input => ({
  ...input,
  prompts: [...input.prompts, 'Check verified outcomes and outstanding work on the project board.'],
});
```

The hook passes `{used, budget, prompts}` from one handler to the next. A reminder cannot confirm a write. Handlers do not receive the conversation text. See the [workflow policy contract](https://github.com/memeloop-online/memeloop/blob/master/docs/WORKFLOWS.md#context-decisions-belong-to-the-workflow).

## Discover tools in a conversation

The default workflow declares `toolDisclosure: 'script'`. When `run-tool-script` is enabled and a Worker is available, it is the only native tool the model sees. The model supplies a separate module as `source`. It receives `tools`, not the workflow's `ctx`. For example, browse the groups and open the first page of `file` tools if available:

```js
export default async ({ tools }) => {
  const groups = await tools.tree();
  if (!groups.some(group => group.root === 'file')) return groups;
  return tools.tree('file', { offset: 0, limit: 20 });
};
```

All four methods are asynchronous. If you know the name and arguments, call `await tools.call('file-read', { path: 'notes.txt' })` directly. Use `await tools.describe(name)` for the full description and any host-supplied `parameters`.

**Breaking change:** `tools.search` now always returns a JSON object `{ items, total, nextOffset?, missed, missedByLanguage }`, not an array. Use `(await tools.search(query)).items` before `find` or `map`.

- `await tools.tree()` returns groups of authorized tools and their counts as `[{ root, count }, …]`. Pass a returned `root` to `tools.tree(root, { offset, limit })` to browse short summaries by name, 20 per page by default.
- `await tools.search(query, { offset, limit })` lists short summaries in `items` ranked by relevance, 10 per page by default. Unicode search ignores case and full-width/half-width differences and recognizes English and Simplified or Traditional Chinese keywords such as `file read`, `读取文件` and `讀取檔案`. An empty query gives `items: []` and `total: 0`.

Both kinds of summaries include `name` and an optional short `description`. Pagination is optional: `offset` starts at 0 and `limit` must be an integer from 1 to 100. Use the exact `name` for calls; search terms are not aliases. The workflow's `ctx.tools` has the same methods but may expose different tools. Only the internal host interface `ScriptTools` retains synchronous `list()`.

The host selects native tools in `toolPolicy.allowedTools` and supplies parameters by tool ID in `toolPolicy.options`. `toolPolicy.disabledTools` excludes actual tool or group IDs and their registered call aliases from discovery, native calls and script dispatch. Conversation selections and individual approvals cannot lift host denials. While script discovery stays active, changing Wiki tools or excluding a child tool changes the catalog without rewriting the model request prefix.

For direct model calls, export `export const capabilities = { toolDisclosure: 'native' };` from a custom workflow MJS module. The model receives individual tool schemas, so catalog changes can change the request prefix. The runtime also takes the native path when the script entry point is unavailable.

### Look up Wiki entries in a script {#wiki-script}

Pass this module as the `source` of `run-tool-script`. `tools.search` finds tools for this turn. The `search` operation of `wiki-catalog` finds published Wiki entries. If you know a keyword, search across groups directly. Otherwise start with `{}` and use a returned `root` to narrow the search.

```js
export default async ({ tools }) => {
  const { items: hits } = await tools.search('wiki-catalog');
  const catalog = hits.find(hit => hit.name === 'wiki-catalog');
  if (!catalog) return { available: hits.map(hit => hit.name) };
  const lookup = async args => {
    const result = await tools.call(catalog.name, args);
    return typeof result === 'string' ? JSON.parse(result) : result;
  };
  const query = 'calendar';
  const found = await tools.search(query);
  const page = await lookup({ operation: 'search', query });
  const missedEn = { tools: found.missedByLanguage.en ?? 0, entries: page.missedByLanguage.en ?? 0 };
  const entry = page.items.find(item => item.role === 'DataSource');
  if (!entry) return { missedEn, matches: page.total, nextOffset: page.nextOffset ?? null };
  const { title, root } = entry;
  const details = await lookup({ operation: 'read', root, title });
  return { missedEn, title, root, description: details.description };
};
```

This script only reads instructions. To run a published query without variables, check that `wiki-run-query` is available, then use `await tools.call('wiki-run-query', { title })`. For ordinary notes use the host's `tiddler-read`. See the [catalog arguments](./wiki.md#wiki-directory) and the [two-turn offline example](./embed.md#session-bridge).

## Delegate to subagents

Workflow MJS (`ctx.tools`) and model scripts (`tools`) have separate catalogs. Look for `agent-delegate` in each. Migrate calls to `spawnAgent`, `task` and `remoteAgent` to `profileId` and `prompt`, adding `nodeId` for a remote executor. The target needs the profile, execution capability and permission. Use matching SDK and host builds and check the catalog for this run.

**If the next step needs the answer**, pass `background: false`. This `run-tool-script` module receives a bounded summary and a child conversation reference. A workflow waiting via `ctx.tools.call` can also read `text` and `steps`; see the [developer example](https://github.com/memeloop-online/memeloop/blob/master/docs/WORKFLOWS.md).

```js
export default async ({ tools }) => {
  const { summary, conversationRef } = await tools.call("agent-delegate", {
    profileId: "memeloop:general-assistant",
    prompt: "Check the examples.",
    background: false,
  });
  return { summary, conversationId: conversationRef.conversationId };
};
```

## Run in the background and request one follow-up

With a background task service, omitting `background` or passing `true` **detaches after registration**. `await` returns a receipt. A `taskId` does not prove success, and normal completion does not wake the parent. Without the service, model scripts cannot detach; the workflow adapter currently waits if the option is omitted. Pass `false` explicitly to wait.

For a single job use `background: { resume: 'Check the results and report failures.', yield: true }`. For one report across several jobs, start the members without individual `resume` instructions. Give their existing IDs to `background-task-on-finish`. This is not a calendar schedule. The following script requires a host that supports delivery:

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

`yield: true` asks the tool loop to end this turn after tool handling. It does not interrupt the script. A join takes 1–128 jobs from this conversation, never other joins. It requests a follow-up after every member finishes or is cancelled. Check `ok` for `finished` tasks; `needsRepair` remains unresolved. Cancelling the join leaves its members alone. Delivery can be deferred while the parent awaits input or approval.

Partial registration failure does not cancel siblings. Before launching anything again, use `background-task-read` to check this conversation’s tasks. Pass `{}` for the newest tasks. Both `cursor` and `limit` are optional (default 32 tasks, maximum 100). Pass `nextCursor` as `cursor` for the next page. To read one task’s status, result summary and resource reference without waiting, pass `{ taskId }` alone. Do not combine `taskId` with `cursor` or `limit`.

`background-task-update` and `background-task-cancel` require `taskId` and the latest `revision`; read again on conflict. For an editable task, change `label` or use `resume: null` to remove the wake-up.

## Start a command

On a CLI node with a terminal manager, use `terminal-start` for all launches. Choose one of these two forms:

```js
await tools.call("terminal-start", { command: "node", args: ["--version"], background: false });
await tools.call("terminal-start", { shell: "bash", command: "node --version", background: false });
```

Direct execution does not split `command`. Pass `args: []` even for a program path with spaces and no arguments. Only `shell: 'bash'` interprets command text as Bash. Omit `args` in that case; the executor must have Bash. Rewrite old `terminal.execute` and `bash` calls.

Use `background` as for child agents. Omit `mode` or pick `interactive` or `service`. With a background service, track jobs by `taskId`. Use `terminal-list` to find sessions in this conversation and pass `sessionId` to `terminal-follow`, `terminal-respond` and other session tools. `maxWaitMs` limits observation; `timeoutMs` at launch sets the command deadline. Without a background service, a detached terminal is session-only and cannot request `resume`. The file tool root does not sandbox commands.

## What happens after a move or restart?

Choosing `nodeId` for a new child, syncing chat history and moving existing work are separate actions. Both hosts must support and authorize [execution handoff](https://github.com/memeloop-online/memeloop/blob/master/docs/HOST_INTEGRATION.md#moving-work-between-executors). Freeze the source conversation and tracked descendants, stage the manifest on the target, confirm source release, then activate the target. The manifest does not move live processes, workspace files or login environments. Calendar schedules need separate host support. After a disconnect, establish which executor owns the work first.

After a restart, a persistent host can reconcile saved completion records. Uncertain work can enter `needsRepair` and trigger a recovery notice. Check for existing effects before retrying. Only use CLI `safeToRestart: true` for explicitly authorized replay of direct commands with non-secret arguments. It does not guarantee restart or restore Bash text, environment overrides or interactive sessions. The destination must still check dependencies and permissions.

## Read and change files on the executor

On the CLI, replace `read_file`, `edit_file` and `write_file` with `file-read`, `file-edit` and `file-write`. Paths are relative to the executor's authorized workspace. `file-list`, `file-find`, `file-tail`, `grep` and `glob` can also help locate text. Files larger than 16 MiB are read-only.

**Write a whole file.** `file-write` accepts only `{ path, content }`. It writes UTF-8, creates missing parent directories and **replaces all existing content**. For partial changes, choose one of two `file-edit` calls:

- Exact replacement: `await tools.call('file-edit', { path: 'notes.txt', oldString: 'Status: draft', newString: 'Status: reviewed' })`. Supply nonempty `oldString` with the original whitespace. It must match exactly once unless you add `replaceAll: true` to replace every occurrence.
- Line edits: pass `{ anchor, edits }` without `path`. The anchor from `file-read` or `file-search` identifies the contents of the entire file.

**Read numbered lines and an anchor.** By default, `await tools.call('file-read', { path: 'notes.txt', offset: 0, limit: 20 })` shows a header such as `[notes.txt#A1B2C3D4]` for editable files, followed by numbered lines like `1:…`, `2:…`. The `#` precedes eight uppercase hexadecimal digits. Read `offset` starts at **0**; display and edit line numbers start at **1**.

For scripts, `format: 'json'` returns `anchor` without brackets, the first line number `startLine`, raw text in `content` without line numbers, and `fileUri`. When `nextByteOffset` is present, pass it as `byteOffset` on the next call and omit `offset`. Use `mode: 'reference'` for just the link.

Run this `run-tool-script` example in a scratch workspace: it creates or replaces `demo/lines.txt`.

```js
export default async ({ tools }) => {
  const path = 'demo/lines.txt';
  const content = '1\n2\n3\n4\n5\n6\n7\n8\n';
  await tools.call('file-write', { path, content });
  const page = await tools.call('file-read', { path, format: 'json' });
  if (!page.anchor || page.content !== content) throw Error('Unexpected demo file');
  return tools.call('file-edit', {
    anchor: page.anchor,
    edits: [
      { at: '3-5', text: 'new' },
      { at: '>6', text: 'inserted' },
      { at: '8', text: null },
    ],
  });
};
```

Every `at` refers to the **original** lines. This replaces lines 3–5 inclusive, inserts after the original line 6 and deletes the original line 8. The result is six lines: `1`, `2`, `new`, `6`, `inserted`, `7`.

Use `'<N'` to insert before line N, `'>N'` after it and `'>$'` to append. For a line or range, `text: null` deletes it and `text: ''` leaves a blank line. Overlapping ranges, out-of-bounds lines or a stale anchor cause the entire batch to fail. If the file changed, check its current contents and line numbers before retrying.

**Edit from search results.** `await tools.call('file-search', { path: 'src', pattern: 'TODO', maxMatches: 20, format: 'json' })` uses `maxMatches` to cap output rows across files (default 50). Within the search budget, complete matching lines from editable text files can provide anchors. JSON `anchors` is an array of strings, one per qualifying file. The default display uses `[path#hash]` headers. Select the anchor by path, not by match index. `onlyMatching: true`, `maxColumns` previews and compressed searches omit anchors. If you need a missing anchor for line edits, call `file-read` on the editable original.

## Ask the user a question

If the host has an answer channel, use `ask-question` instead of `askUserQuestion`. Ask one question per call and wait for a string answer. An answer does not grant tool permissions.

```js
export default async ({ tools }) =>
  tools.call("ask-question", {
    question: "Which report do you want?",
    inputType: "single-select",
    options: [{ label: "Summary" }, { label: "Full report" }],
    allowFreeform: false,
    timeoutMs: 60000,
  });
```

`inputType` defaults to `text`, with `single-select` and `multi-select` also available. Each option has a `label` and optional `description`. `allowFreeform` defaults to true. If supplied, `timeoutMs` must be 1–3,600,000 milliseconds. Without an answer channel, ask in the conversation. Never interpret a timeout as consent.

## Deliver an artifact to the user

In the main conversation where the file should appear, check `await tools.describe('artifact-submit')` first. The current default workflow lists this tool, but availability depends on the installed version, host and conversation settings. A summary, path or hash returned by a subagent does not by itself deliver a file to the main conversation.

Submit one nonempty attachment per call. A reference can describe a file of up to **2 GiB minus one byte** (2,147,483,647 bytes). Upload, import, preview and model input can have smaller limits. Choose one source:

- `contentHash`: reuse an attachment **already referenced by this conversation and present on the executor**. Copy its `sha256:` reference followed by 64 lowercase hexadecimal digits. A hash known only to a child conversation isn't sufficient.
- `path`: the executor must support file import and authorize reading a nonempty file in its workspace. For example, `await tools.call('artifact-submit', { path: 'reports/review.pdf', filename: 'review.pdf' })`. On a remote executor this path does not refer to the initiating device's disk.

If `image-generate` is also available, generate and deliver an image in one tool script:

```js
export default async ({ tools }) => {
  const image = await tools.call("image-generate", { prompt: "A blue cat" });
  await tools.call("artifact-submit", {
    contentHash: image.attachments[0].contentHash,
    caption: "Blue cat illustration",
  });
  return "Illustration delivered";
};
```

The optional `filename` is a display name, not a path. The optional `caption` accepts up to 2,000 characters. A successful submission creates a separate `assistant` message, even without a caption. It does not overwrite the answer. The `return` above only reports the outcome to the model.

Main conversation sync carries visible text and attachment references only, not file bytes. Fetch the file on demand from a paired device that has it. The receiving device needs read access to that conversation. Desktop and mobile hosts can opt into local caching; sync does not enable it. The hash verifies content, not permission. If only the text appears, check whether the source is online, the file still exists and the grant is valid.

## Upgrade and back up the CLI

On first opening an older database, the CLI migrates and verifies attachments in chunks. Back up before upgrading and allow enough free space for a copy of the files. SQLite retains metadata, references and transfer progress. The database file does not automatically shrink.

Stop writes and close the CLI before copying the database and its sibling `.attachments` directory. For example, restore `agent.sqlite` and `agent.sqlite.attachments/` together. Main conversation sync copies references, not a backup of the files.

## Preview content, add controls or deliver a file?

| Goal                                     | What to use and what to expect                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Show a formatted report in a message     | Web chat displays a `contentType: 'text/html'` message body as a static preview in a sandboxed iframe. Message scripts cannot run or submit forms. The host handles links.                                                                                                          |
| Display Wiki markup                      | A `text/vnd.tiddlywiki` message needs a renderer from an active Wiki for WikiText preview. The source remains readable when rendering is unavailable. The rendered result is still a static preview.                                                                                |
| Add buttons or menus in Wiki chat        | Use [Wiki UI slots](./wiki.md) such as `MessageActions` beside a message or `ComposerActions` in the composer. The running Wiki provides the interaction, not a script in the message.                                                                                              |
| Deliver an HTML report the user can save | Submit `report.html` with `artifact-submit`. The host can offer attachment actions to open or save it. Delivery neither runs the file in chat nor installs a Wiki slot. Check the source before opening the file externally: the preview sandbox does not apply to downloaded files. |
