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

In a `run-tool-script` module, use `await tools.list()` or `await tools.search('wiki')` to find authorized tools. `await tools.describe('wiki-catalog')` returns the full description, including any attached guide, and the `parameters` schema. `tools.search` searches tool summaries, not tiddlers.

| Call inside `export default async ({ tools }) => { … }` | Result |
| --- | --- |
| `await tools.call('wiki-catalog', {})` | Groups with `kind`, `root`, `count`, `introductions` and `next` arguments |
| `await tools.call('wiki-catalog', { root: 'local' })` | Local entries. For a plugin, copy its `root` from the first call |
| `await tools.call('wiki-catalog', { operation: 'search', query: 'events', fullText: true })` | Matching published entries, including readable text in the search |
| `await tools.call('wiki-catalog', { operation: 'read', title: 'Calendar/Guide' })` | One exact entry. JS entries expose metadata and parameters, not source |

`root` scopes browse, search or read to a group. `title` is an entry ID, not a group or a tool name. Only search accepts `query` (required) and `fullText`. Browse, search and query results default to 25 items (`limit`: 1–100); pass `nextOffset` as `offset` with the same arguments for the next page. Read is not paginated.

For a published `DataSource`, call `wiki-run-query` with `{ title }` to get matching tiddler titles. For `Actions`, call `wiki-run-action` with `{ title, variables: { caption: 'Breakfast' } }` using the entry's documented string variables. Check the resulting state: `invoked: true` only confirms dispatch. Neither tool accepts `root` or executable source. Call a registered `ai-tool` by its own `name`. A workflow hook is not a callable tool.

## Expose ordinary notes separately

`Calendar/Help` is not a published entry. Continuing the example, expose only the reader your host implements:

```js
const [reader] = createWikiTools({
  handlers: {
    'wiki-read': ({ title, workspaceId = 'calendar' }, invocation) => {
      if (invocation?.conversationId !== 'demo' || workspaceId !== 'calendar' || title !== 'Calendar/Help') {
        throw new Error('Not allowed');
      }
      return instance.wiki.getTiddler(title).getFieldString('text', '');
    },
  },
});
console.log(await reader.execute({ title: 'Calendar/Help' }, scope));
```

Return the authorized reader alongside the published tools in your session resolver. `createWikiTools` validates inputs but does not grant access, select storage or implement reads and writes. `createWikiToolSchemas()` returns schemas only. Restrict `searchModes` (keyword by default) and `listOptions` to capabilities your host supports. Do not enable arbitrary filters on an untrusted Wiki.

See the [offline example](https://github.com/memeloop-online/memeloop/blob/master/website/examples/wiki.mjs), [embedding guide](https://memeloop-online.github.io/memeloop/en/embed/#wiki-host), [中文指南](https://memeloop-online.github.io/memeloop/embed/#wiki-host) and [API reference](https://memeloop-online.github.io/memeloop/wiki-api/).
