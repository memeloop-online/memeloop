# @memeloop/mcp

Optional host adapter for MCP SDK v1. The portable entry imports only types. It never reads configuration, starts a process, grants permissions or registers tools.

```js
import { createMcpToolSource } from '@memeloop/mcp';

const source = createMcpToolSource({ client }); // already connected, host-owned
const tools = (await source.listTools({ signal }))
  .filter(t => t.name === 'lookup')
  .map(t => ({ ...t, name: 'catalog-lookup', effect: 'read' }));
for (const descriptor of tools) registerTool(descriptor); // host descriptor API
```

The host chooses trusted tools and effects (default `unknown`), checks local name collisions and unregisters before teardown. For a positional registry pass `t.name, t.execute, t.parameters, t.effect`. Renaming does not change the remote name. Discovery follows all cursors, rejects duplicate names and repeated cursors, and preserves the SDK `inputSchema` unchanged as `parameters`. The host must filter discovered tools before exposing them (also before `serveWithTools` below). Output validation is delegated to the SDK. SDK v1 rebuilds its output schema cache on each page, so tools from earlier pages may not be validated. Hosts requiring full coverage must validate those outputs separately.

```js
import { connectStdio } from '@memeloop/mcp/node';

const source = await connectStdio({ command, args, cwd }); // trusted host values only
try {
  const tools = await source.listTools({ signal });
  await serveWithTools(tools.filter(isTrusted)); // keep alive through the last call
} finally {
  await source.dispose();
}
```

Only explicit `connectStdio` starts a child via SDK StdioClientTransport. Connection failure closes the created client. Disposal shares one close promise; borrowed disposal does nothing. No model timeout is added.

`execute(input, invocation)` forwards `invocation.signal`. Success returns `{ result: { content, structuredContent? } }` for Core payload retention, without promoting remote metadata to Core control fields. MCP `isError` throws `McpToolError` with the original reply in `.result`: Core treats thrown errors as failures, not a bare `isError` field. SDK exceptions propagate.

Run `npm test` in this package after workspace installation. The local echo fixture uses Node stdio only.
