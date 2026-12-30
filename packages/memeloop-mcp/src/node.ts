import { Client } from '@modelcontextprotocol/sdk/client';
import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createMcpToolSource } from './index.js';

/** Start only the server explicitly selected by the host. */
export async function connectStdio(options: StdioServerParameters) {
  const client = new Client({ name: '@memeloop/mcp', version: '0.1.0' });
  const transport = new StdioClientTransport(options);
  let closing: Promise<void> | undefined;
  const dispose = () => closing ??= client.close();
  try {
    await client.connect(transport);
    return { ...createMcpToolSource({ client }), dispose };
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  }
}
