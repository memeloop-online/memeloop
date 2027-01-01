# @memeloop/tiddlywiki

Connect a **running TiddlyWiki** to a MemeLoop workflow. TiddlyWiki loads plugins; this adapter discovers their guides, actions, filters, JavaScript tools and hooks. It does not need a second plugin registry or a public Wiki server.

```sh
npm install memeloop@^0.11.0 @memeloop/tiddlywiki@^0.5.0 tiddlywiki
```

For a browser or React Native client, import `wikiWebRpc`, `type WikiWebRequest` and
`type WikiWebResponse` from `@memeloop/tiddlywiki/web`. This entry has no Node dependencies.
Use `wikiWebRpc.assertParameters(request)` before sending a request. Paths must start
with a single slash and contain no backslash, CR, LF or NUL. A `gzip: true` response
contains a base64-encoded gzip body. The Node entry re-exports the same contract
alongside `serveWikiRequest`, `packWikiResponse` and `unpackWikiResponse`.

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
    'tiddler-read': ({ title }, invocation) => {
      if (invocation?.conversationId !== 'demo' || title !== 'Calendar/Help') {
        throw new Error('Not allowed');
      }
      return instance.wiki.getTiddler(title).getFieldString('text', '');
    },
  },
});
console.log(await reader.execute({ title: 'Calendar/Help' }, scope));
```

Both `createWikiTools` and `createWikiToolSchemas` default to `workspaceSelection: 'selectable'`. An explicit `workspaceId` wins. With `createWikiTools({ handlers, resolveWiki })`, an omitted ID is resolved by `await resolveWiki(conversationId)` at invocation time. Return `undefined` to use the handler's default. Handlers must check authorized IDs, never treat them as paths. In `'single'` mode the host binds the workspace, `workspaceId` is rejected and the resolver is not called.

Implement `wiki-list({})` to discover knowledge bases and `wiki-create({ folder })` for explicit creation. Neither takes a workspace ID. Use `tiddler-list` to list notes inside one Wiki. Note tools use the `tiddler-` prefix (`search`, `read`, `put`, `patch`, `delete`, `backlinks`, `recent`, `tree`, `errors`); `wiki-list-plugins`, `wiki-reindex` and the publication APIs retain their names.

The CLI uses `<dataDir>/wikis/default` for private agent notes when no Wiki root is configured. An empty read does not create a folder. The first `tiddler-put` initializes only `default`. For other Wikis, `wiki-create({ folder })` accepts a folder name under the Wiki root or an explicit absolute path such as `/repo/.memeloop/wiki`. It initializes an absent or empty folder, or opens an existing `tiddlywiki.info` without replacing it. It returns `{ workspaceId, title }` without changing the conversation selection. External IDs are absolute paths: store the ID with the owning node to reopen it directly after restart. `wiki-list` combines direct children of the configured root with currently loaded Wikis; it never searches for projects. Writes use the TiddlyWiki filesystem adaptor (`.tid` for ordinary notes). An explicitly configured Wiki root defaults to read-only access.

Return the authorized reader alongside the published tools in your session resolver. `createWikiTools` validates inputs but does not grant access, select storage or implement reads and writes. `createWikiToolSchemas()` returns schemas only. Restrict `searchModes` (keyword by default) and `listOptions` to capabilities your host supports. Do not enable arbitrary filters on an untrusted Wiki.

See the [offline example](https://github.com/memeloop-online/memeloop/blob/master/website/examples/wiki.mjs), [embedding guide](https://memeloop-online.github.io/memeloop/en/embed/#wiki-host), [中文指南](https://memeloop-online.github.io/memeloop/embed/#wiki-host) and [API reference](https://memeloop-online.github.io/memeloop/wiki-api/).

## Wiki model providers

Tag a non-draft tiddler with `$:/tags/AI/Provider`. Its text is JSON, not executable code. Keep credentials, headers and transport configuration in the owner account, never in the Wiki. A declaration advertises a model; it does not grant permission to use it.
