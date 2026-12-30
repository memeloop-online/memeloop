import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

// Bare node --test also discovers this module. Only serve explicit child invocations.
if (process.argv[2] === '--serve') {
  const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'echo', inputSchema: { type: 'object', additionalProperties: true } }],
  }));
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const { message } = params.arguments;
    if (message === 'wait') {
      signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
      started.resolve();
      await cancelled.promise;
    }
    if (message === 'started') await started.promise;
    if (message === 'cancelled') await cancelled.promise;
    return {
      content: [{ type: 'text', text: params.arguments.message }],
      structuredContent: params.arguments,
      isError: params.arguments.fail === true,
    };
  });
  await server.connect(new StdioServerTransport());
}
