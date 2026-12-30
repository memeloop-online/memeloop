import type { Client } from '@modelcontextprotocol/sdk/client';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

type Invocation = { signal?: AbortSignal };
export interface McpToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  effect: 'unknown';
  execute(input: Record<string, unknown>, invocation?: Invocation): Promise<{ result: Pick<CallToolResult, 'content' | 'structuredContent'> }>;
}

export class McpToolError extends Error {
  constructor(name: string, readonly result: CallToolResult) {
    const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []);
    super(text.join('\n') || JSON.stringify(result.structuredContent ?? result.content) || 'MCP tool failed: ' + name);
    this.name = 'McpToolError';
  }
}

/** Borrow an already connected client. Discovery never registers tools. */
export function createMcpToolSource({ client }: { client: Pick<Client, 'listTools' | 'callTool'> }) {
  return {
    async listTools({ signal }: Invocation = {}): Promise<McpToolDescriptor[]> {
      const tools: McpToolDescriptor[] = [];
      const names = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        signal?.throwIfAborted();
        const page = await client.listTools(cursor === undefined ? {} : { cursor }, { signal });
        signal?.throwIfAborted();
        for (const { name, description, inputSchema } of page.tools) {
          if (names.has(name)) throw new Error('Duplicate MCP tool: ' + name);
          names.add(name);
          tools.push({
            name, description: description ?? name, parameters: inputSchema, effect: 'unknown',
            async execute(input, { signal } = {}) {
              signal?.throwIfAborted();
              const result = await client.callTool({ name, arguments: input }, undefined, { signal });
              signal?.throwIfAborted();
              if (!Array.isArray(result.content)) throw new Error('Invalid MCP tool result: ' + name);
              const output = result as CallToolResult;
              if (output.isError) throw new McpToolError(name, output);
              // Core retains non-string payloads only inside the result envelope.
              const { content, structuredContent } = output;
              return { result: structuredContent === undefined ? { content } : { content, structuredContent } };
            },
          });
        }
        cursor = page.nextCursor;
        if (cursor !== undefined) {
          if (cursors.has(cursor)) throw new Error('MCP cursor cycle');
          cursors.add(cursor);
        }
      } while (cursor !== undefined);
      return tools;
    },
    async dispose(): Promise<void> { /* borrowed */ },
  };
}
