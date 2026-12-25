---
title: Workflows, subagents and artifacts
---

To change how an assistant critiques a report, edit the instructions in its Persona. To require two independent reviews before delivery, change the steps in the workflow. Several Personas can share one workflow. The host still controls file and device access.

## Create a reviewer from a built-in Persona

`getBuiltinPersonas()` returns fresh editable presets on every call. This `Persona` keeps the general assistant's `scriptReference`, which selects the default workflow `builtin:agent-tool-loop/default`. It supplies its own main prompt tree, a tree named `rules` and a context compaction threshold.

```ts
import { getBuiltinPersonas, toPersona, toStoredPersona, type Persona } from 'memeloop';

const base = getBuiltinPersonas().find(p => p.id === 'memeloop:general-assistant');
if (!base) throw new Error('Missing general assistant');

const reviewer: Persona = {
  id: 'team:reviewer',
  name: 'Reviewer',
  description: 'Check reports against their sources.',
  version: '1.0.0',
  scriptReference: base.scriptReference,
  contributions: {
    prompts: [{
      id: 'review', role: 'system',
      children: [{ id: 'scope', text: 'Review the report.' }],
    }],
    promptTrees: {
      rules: [{ id: 'cite', role: 'system', text: 'Cite a source for each finding.' }],
    },
    settings: { threshold: 0.8 },
  },
};
const profile = toStoredPersona(reviewer);
const editable = toPersona(profile);
console.log(editable.contributions.promptTrees?.rules);
```

`id`, `name`, `description`, `scriptReference` and `contributions` are required. `version` is optional. `contributions` can be `{}` or supply the main tree's root nodes (`prompts`), additional trees by name (`promptTrees`) and saved values (`settings`). Values must be strings, finite numbers or booleans. The workflow declares which settings it uses. You author the prompt trees; the runtime does not extract skills from conversations.

`toStoredPersona(reviewer)` converts `contributions` to the host's `agentFrameworkConfig`. It does not write to a database or start a conversation. Never pass both representations. `toPersona(profile)` returns a detached Persona for editing or reuse. It omits prompt plugins, tool permissions, device-specific model routes and conversation inputs. Without an explicit `scriptReference`, `toPersona(profile)` throws `TypeError`.

Both conversation (`agent-tool-loop`) and orchestration (`agent-agent-loop`) workflow modules expose a read-only `ctx.persona` getter. If the active profile has an explicit `scriptReference`, each read returns a fresh copy; otherwise it returns `undefined`. For example, `ctx.persona?.contributions.settings?.threshold` reads the Persona's saved threshold. Editing the copy does not change the running workflow.

## Why are the review rules missing?

The default MJS sets `capabilities.promptTemplate` to `['profile', 'toolGuides']`, so saving `rules` alone does not include it in a request. To use it, declare this order in a custom workflow MJS and point the Persona's `scriptReference` at that workflow:

```js
export const capabilities = {
  promptTemplate: ['profile', 'persona:rules', 'toolGuides'],
};
```

1. `profile` selects `contributions.prompts` and must appear exactly once. The template is a tree of `PromptNode` objects with distinct IDs. A child without a `role` adds text to its parent message; a child with a `role` starts a separate message. Disabling a node skips its subtree.
2. `persona:rules` selects `contributions.promptTrees.rules`. A missing tree contributes nothing. Unselected trees are not appended.
3. `toolGuides` includes authorized guides in native mode. It stays empty during script discovery, where scripts look up guides on demand. No segment may appear twice.

The model request still puts all `system` messages first, including retained compaction summaries. A `system` rule therefore precedes any `user` examples in the main tree even though `persona:rules` comes second. Changing segment order does not change roles or tool permissions.

## Discover tools in a conversation

The default workflow declares `toolDisclosure: 'script'`. When `runToolScript` is enabled and a Worker is available, it is the only native tool the model sees. The model supplies a separate module as `source`. It receives `tools`, not the workflow's `ctx`. For example, check whether the host offers `wikiRead` and inspect its arguments:

```js
export default async ({ tools }) => {
  const matches = await tools.search('wiki');
  const read = matches.find(tool => tool.name === 'wikiRead');
  if (!read) return matches;
  return await tools.describe(read.name);
};
```

All four methods are asynchronous. `await tools.list()` and `await tools.search(query)` return only names and short descriptions. `await tools.describe(name)` returns the full description and any `parameters` supplied by the host. If you know the signature, call `await tools.call('wikiRead', { title: 'Home' })` directly. Use the exact name returned by discovery.

The host stores tool or group IDs in `agentFrameworkConfig.disabledTools`, not display labels. Disabling a group also disables its registered call aliases. Calls are checked even after discovery. In script mode, changing Wiki tools or exclusions changes the script catalog without rewriting the model request prefix. The executor's host and conversation permissions determine the actual catalog.

For direct model calls, export `export const capabilities = { toolDisclosure: 'native' };` from a custom workflow MJS module. The model receives individual tool schemas, so catalog changes can change the request prefix. The runtime also takes the native path when the script entry point is unavailable.

## Delegate to subagents

Both core and orchestration workflows expose `ctx.tools` to their MJS modules. Check `await ctx.tools.list()` for this run. Use `await ctx.tools.call('runChildAgent', { profileId, prompt })` only when the host supports child runs and permissions allow it. The script chooses the order, concurrency and review policy. The host manages cancellation and recovery through the runtime. See the [developer example](https://github.com/memeloop-online/memeloop/blob/master/docs/WORKFLOWS.md).

Delegating in an ordinary conversation does not require switching workflows. The model's `runToolScript` module has its own `tools` catalog. It does not automatically inherit the workflow's `runChildAgent`. If the catalog includes `spawnAgent`, pass this module as `source`. Use a `definitionId` installed by the host.

```js
export default async ({ tools }) => {
  const tasks = ['Summarize the implementation', 'Review test coverage'];
  const reports = await Promise.all(tasks.map(message =>
    tools.call('spawnAgent', { definitionId: 'memeloop:general-assistant', message })
  ));
  return reports.map(({ summary, conversationRef }) => ({
    summary, conversationId: conversationRef.conversationId
  }));
};
```

`Promise.all` returns results in invocation order. A rejection doesn't cancel its siblings. Use `Promise.allSettled` to handle individual failures. Place dependent calls after `await`. The detailed history stays in each child conversation. The script receives summaries and conversation references and returns its result to the parent model. Each subagent's model requests are metered separately.

## Deliver an artifact to the user

In the main conversation where the file should appear, check `await tools.describe('submitArtifact')` first. The current default workflow lists this tool, but availability depends on the installed version, host and conversation settings. A summary, path or hash returned by a subagent does not by itself deliver a file to the main conversation.

Submit one nonempty attachment per call. A reference can describe a file of up to **2 GiB minus one byte** (2,147,483,647 bytes). Upload, import, preview and model input can have smaller limits. Choose one source:

- `contentHash`: reuse an attachment **already referenced by this conversation and present on the executor**. Copy its `sha256:` reference followed by 64 lowercase hexadecimal digits. A hash known only to a child conversation isn't sufficient.
- `path`: the executor must support file import and authorize reading a nonempty file in its workspace. For example, `await tools.call('submitArtifact', { path: 'reports/review.pdf', filename: 'review.pdf' })`. On a remote executor this path does not refer to the initiating device's disk.

If `generateImage` is also available, generate and deliver an image in one tool script:

```js
export default async ({ tools }) => {
  const image = await tools.call('generateImage', { prompt: 'A blue cat' });
  await tools.call('submitArtifact', {
    contentHash: image.attachments[0].contentHash,
    caption: 'Blue cat illustration'
  });
  return 'Illustration delivered';
};
```

The optional `filename` is a display name, not a path. The optional `caption` accepts up to 2,000 characters. A successful submission creates a separate `assistant` message, even without a caption. It does not overwrite the answer. The `return` above only reports the outcome to the model.

Main conversation sync carries visible text and attachment references only, not file bytes. Fetch the file on demand from a paired device that has it. The receiving device needs read access to that conversation. Desktop and mobile hosts can opt into local caching; sync does not enable it. The hash verifies content, not permission. If only the text appears, check whether the source is online, the file still exists and the grant is valid.

## Upgrade and back up the CLI

On first opening an older database, the CLI migrates and verifies attachments in chunks. Back up before upgrading and allow enough free space for a copy of the files. SQLite retains metadata, references and transfer progress. The database file does not automatically shrink.

Stop writes and close the CLI before copying the database and its sibling `.attachments` directory. For example, restore `agent.sqlite` and `agent.sqlite.attachments/` together. Main conversation sync copies references, not a backup of the files.

## Preview content, add controls or deliver a file?

| Goal | What to use and what to expect |
| --- | --- |
| Show a formatted report in a message | Web chat displays a `contentType: 'text/html'` message body as a static preview in a sandboxed iframe. Message scripts cannot run or submit forms. The host handles links. |
| Display Wiki markup | A `text/vnd.tiddlywiki` message needs a renderer from an active Wiki for WikiText preview. The source remains readable when rendering is unavailable. The rendered result is still a static preview. |
| Add buttons or menus in Wiki chat | Use [Wiki UI slots](./wiki.md) such as `MessageActions` beside a message or `ComposerActions` in the composer. The running Wiki provides the interaction, not a script in the message. |
| Deliver an HTML report the user can save | Submit `report.html` with `submitArtifact`. The host can offer attachment actions to open or save it. Delivery neither runs the file in chat nor installs a Wiki slot. Check the source before opening the file externally: the preview sandbox does not apply to downloaded files. |
