# @memeloop/tiddlywiki

Connect a **running TiddlyWiki** to a MemeLoop workflow. TiddlyWiki loads plugins; this adapter discovers their guides, actions, filters, JavaScript tools and hooks. It does not need a second plugin registry or a public Wiki server.

```sh
npm install memeloop@^0.7.1 @memeloop/tiddlywiki@^0.1.0 tiddlywiki
```

```js
import { createWikiHost } from '@memeloop/tiddlywiki';
import { bootWiki } from '@memeloop/tiddlywiki/node';

const instance = await bootWiki({ tiddlers: [
  { title: 'Calendar/Guide', tags: ['$:/tags/AI/Prompt/Describe'], text: 'Read Calendar/Help to learn about events.' },
] });
const wiki = createWikiHost({ instance, workspaceId: 'calendar' });
const tools = await wiki.resolveConversationTools('demo');
console.log(tools.map(tool => tool.name)); // ['wiki_plugin_guide']
```

For an existing Wiki, pass the booted `$tw` instead and skip the Node import. In a backend use `bootWiki({ path })` for a trusted directory containing `tiddlywiki.info`, or omit the path for memory only. The host owns persistence, synchronization, and workspace authorization.

Spread `...wiki` into the context passed to `createMemeLoopRuntime` or compose the two resolvers with existing host resolvers. Use `allowConversation` and `isActive` to prevent stale or cross-workspace access. The default `read` mode exposes the directory only. `access: 'trusted'` additionally enables published filters, actions, registered JS tools and workflow hooks. It is **not** a sandbox: only boot trusted plugin code. Provide your normal Wiki reader for ordinary notes and skills.

See the [offline example](https://github.com/memeloop-online/memeloop/blob/master/website/examples/wiki.mjs), [embedding guide](https://memeloop-online.github.io/memeloop/en/embed/#wiki-host), [中文指南](https://memeloop-online.github.io/memeloop/embed/#wiki-host) and [API reference](https://memeloop-online.github.io/memeloop/wiki-api/).
