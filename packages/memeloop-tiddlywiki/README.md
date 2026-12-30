# @memeloop/tiddlywiki

Connect a **running TiddlyWiki** to a MemeLoop workflow. TiddlyWiki loads plugins; this adapter discovers their guides, actions, filters, JavaScript tools and hooks. It does not need a second plugin registry or a public Wiki server.

```sh
npm install memeloop@^0.8.0 @memeloop/tiddlywiki@^0.2.1 tiddlywiki
```

## Browse a live Wiki

Run this as a Node ES module. It reads a published introduction without a model, server or Wiki folder.

```js
import { createWikiHost, createWikiTools } from '@memeloop/tiddlywiki';
import { bootWiki } from '@memeloop/tiddlywiki/node';

const instance = await bootWiki({ tiddlers: [
  { title: 'Calendar/Guide', tags: ['$:/tags/AI/Prompt/Describe'], text: 'Read Calendar/Help to learn about events.' },
  { title: 'Calendar/Help', text: 'Each event has a caption and a time.' },
] });
const wiki = createWikiHost({
  instance, workspaceId: 'calendar', allowConversation: id => id === 'demo',
});
const scope = { conversationId: 'demo', runId: 'first' };
const [catalog] = await wiki.resolveConversationTools(scope.conversationId, scope.runId);
const groups = await catalog.execute({}, scope);
const local = groups.items.find(group => group.root === 'local');
const entries = await catalog.execute(local.next, scope);
const { title, root } = entries.items[0];
const guide = await catalog.execute({ operation: 'read', root, title }, scope);
console.log(guide.text); // Read Calendar/Help to learn about events.
```

For an existing Wiki, pass the booted `$tw` instead and skip the Node import. In a backend use `bootWiki({ path })` for a trusted directory containing `tiddlywiki.info`, or omit the path for memory only. The host owns persistence, synchronization, and workspace authorization.

Spread `...wiki` into the context passed to `createMemeLoopRuntime`, or compose `resolveConversationTools` and `resolveWorkflowHookHandlers` with your existing resolvers. Check the session with `allowConversation`, instance ownership with `isActive`, and individual entries with `visible`. Re-resolve after a revision change. The default `read` access exposes only the catalog, and only when it has visible entries. `access: 'trusted'` also enables published filters, actions, registered JS tools and matching workflow hooks. Neither mode sandboxes TW startup code.

## Call tools from a script

In a `run-tool-script` module, use `await tools.search('calendar')` for ranked matches (default 10) or `await tools.tree()` for groups and counts. Copy a returned root into `await tools.tree(root)` for up to 20 summaries. `wiki` contains host operations; `wiki:local` and `wiki:plugin:$:/plugins/author/calendar` are examples of roots for published tools. Neither API searches ordinary notes.

Search, expanded branches and `tools.describe(name)` include `source`: `type` (`Actions`, `DataSource` or `ai-tool`), `tiddlerTitle`, `origin` (`shadow`, `override` or `local`) and, for shadows and overrides, the actual `pluginTitle` reported by TW. Copy the returned `name`, not the caption. JS keeps its declared name. Other names qualify the exact title with `wiki:action:` or `wiki:query:`; reserved characters are escaped and oversized identifiers use a title digest. Changing the caption does not change the name.

```js
export default async ({ tools }) => {
  const [hit] = await tools.search('Calendar/Find');
  if (!hit) return 'Unavailable';
  const { name, source, parameters } = await tools.describe(hit.name);
  if (source?.type !== 'DataSource' || parameters.required?.length) return { name, source, parameters };
  return tools.call(name, {});
};
```

An Actions or DataSource tiddler may declare `parameters` as a JSON object schema, just like a JS tool. Pass that object **directly**, e.g. `{ caption: 'Breakfast' }` for a declared `caption`. Keys become TW variables, with non-string values encoded as JSON. A malformed schema leaves documentation only. Without a schema, Actions accept `{ variables: { caption: 'Breakfast' } }` using documented string variables, and DataSources accept `{ limit, offset }`. If the variables are documented only in the body, use `await tools.call('wiki-catalog', { operation: 'read', title: hit.source.tiddlerTitle })`. Only the published WikiText or filter runs. `invoked: true` confirms dispatch, not a state change.

The quoted guide groups visible Describe entries by canonical language (for example, `Wiki plugins (zh-Hans):` followed by `- contacts: …`). Local entries keep their titles. Plugin labels use the shortest unambiguous root suffix, adding an author or namespace only for collisions. Each introduction gets one line. These labels are for display only: use the catalog’s exact `root` and `title` for navigation and the published tool name for calls.

`wiki-catalog` is optional for calling tools. Keep it for introductions, readable documentation and full-text searches. `await tools.describe('wiki-catalog')` includes the attached guide, if present.

| Call inside `export default async ({ tools }) => { … }` | Result |
| --- | --- |
| `await tools.call('wiki-catalog', {})` | Groups with `type`, `root`, `count`, `introductions` and `next` arguments |
| `await tools.call('wiki-catalog', { root: 'local' })` | Local entries. For a plugin, copy its `root` from the first call |
| `await tools.call('wiki-catalog', { operation: 'search', query: 'events', fullText: true })` | Matching published entries, including readable text in the search |
| `await tools.call('wiki-catalog', { operation: 'read', title: 'Calendar/Guide' })` | One exact entry. JS entries expose metadata and parameters, not source |

`root` scopes browse, search or read to a group. `title` is an entry ID, not a group or a tool name. Only search accepts `query` (required) and `fullText`. Browse, search and query results default to 25 items (`limit`: 1–100); pass `nextOffset` as `offset` with the same arguments for the next page. Read is not paginated.

The compatibility tools `wiki-run-query` (`{ title }`) and `wiki-run-action` (`{ title, variables }`) also remain available for existing workflows. Neither accepts `root` or executable source. A workflow hook is not a callable tool.

## Expose ordinary notes separately

`Calendar/Help` is not a published entry. Continuing the example, expose only the reader your host implements:

```js
const [reader] = createWikiTools({
  workspaceSelection: 'single',
  handlers: {
    'wiki-read': ({ title }, invocation) => {
      if (invocation?.conversationId !== 'demo' || title !== 'Calendar/Help') {
        throw new Error('Not allowed');
      }
      return instance.wiki.getTiddler(title).getFieldString('text', '');
    },
  },
});
console.log(await reader.execute({ title: 'Calendar/Help' }, scope));
```

Both `createWikiTools` and `createWikiToolSchemas` default to `workspaceSelection: 'selectable'`. Omission uses the host default; handlers must resolve explicit IDs against authorized existing workspaces for reads and writes, never as paths. CLI `read` and `trusted` control operations, not workspace selection. For strict single-project hosts only, with `'single'`, schemas omit the top-level `workspaceId` and tools reject it before calling handlers. The host binds the workspace through `instance` above. No workspace listing is provided unless you implement `wiki-list-workspaces`.

Return the authorized reader alongside the published tools in your session resolver. `createWikiTools` validates inputs but does not grant access, select storage or implement reads and writes. `createWikiToolSchemas()` returns schemas only. Restrict `searchModes` (keyword by default) and `listOptions` to capabilities your host supports. Do not enable arbitrary filters on an untrusted Wiki.

See the [offline example](https://github.com/memeloop-online/memeloop/blob/master/website/examples/wiki.mjs), [embedding guide](https://memeloop-online.github.io/memeloop/en/embed/#wiki-host), [中文指南](https://memeloop-online.github.io/memeloop/embed/#wiki-host) and [API reference](https://memeloop-online.github.io/memeloop/wiki-api/).

## Wiki model providers

Tag a non-draft tiddler with `$:/tags/AI/Provider`. Its text is JSON, not executable code. Keep credentials, headers and transport configuration in the owner account, never in the Wiki. A declaration advertises a model; it does not grant permission to use it.
