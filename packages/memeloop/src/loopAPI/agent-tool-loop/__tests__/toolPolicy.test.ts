import { describe, expect, it, vi } from 'vitest';

import { configureLoopTestContext } from '../../../__tests__/testLoopContext.js';
import { createTestStorage } from '../../../__tests__/testStorage.js';
import type { AgentDefinition } from '../../../agent/types.js';
import type { PortableLlmRequest } from '../../../llm/request.js';
import type { PortableLlmStreamPart } from '../../../llm/response.js';
import { createAgentToolLoopRunner } from '../directRunner.js';
import { prepareAgentExecutionModelRequest } from '../executionModelContext.js';

describe('tool selection at the request and dispatch boundaries', () => {
  it.each(['native', 'script'] as const)('denies a selected group and its aliases in %s mode', async toolDisclosure => {
    const definition: AgentDefinition = {
      id: 'test:agent',
      name: 'Test',
      description: '',
      contributions: { prompts: [{ id: 'base', text: 'Use available tools.' }] },
      toolPolicy: {
        allowedTools: ['notes', 'writeNote', 'write-note', 'readNote', 'runToolScript'],
        disabledTools: ['notes'],
        options: { notes: { notesParam: {}, approval: { mode: 'auto' } } },
      },
    };
    const storage = createTestStorage();
    const execute = vi.fn(async () => 'executed');
    const plugin = vi.fn();
    const requests: PortableLlmRequest[] = [];
    const context = configureLoopTestContext({
      storage,
      localNodeId: 'test-node',
      workflowCapabilities: { toolDisclosure },
      resolveAgentDefinition: async () => definition,
      promptPlugins: new Map([['notes', plugin]]),
      tools: {
        registerTool: vi.fn(),
        getTool: () => execute,
        listTools: () => ['writeNote', 'readNote', 'runToolScript'],
        hasTool: () => true,
        getToolCallNames: id => id === 'notes' ? ['writeNote'] : [],
        canCallFromScript: () => true,
      },
      llmProvider: {
        name: 'test',
        async *chat(request): AsyncGenerator<PortableLlmStreamPart> {
          requests.push(request);
          if (requests.length === 1) {
            const source = `export default async ({tools}) => {
              const names = (await tools.list()).map(tool => tool.name);
              if (!names.includes('readNote') || names.includes('writeNote')) throw new Error('incorrect catalog');
              try { await tools.call('writeNote', {}); } catch { return 'excluded'; }
              throw new Error('unexpected dispatch');
            }`;
            if (toolDisclosure === 'script') {
              yield { type: 'tool-call', toolCallId: 'script', toolName: 'runToolScript', input: { source } };
            } else {
              yield { type: 'tool-call', toolCallId: 'native', toolName: 'write-note', input: {} };
            }
            yield { type: 'finish', finishReason: 'tool-calls' };
          } else {
            yield { type: 'text-delta', id: 'done', text: 'Done' };
            yield { type: 'finish', finishReason: 'stop' };
          }
        },
      },
    });
    const conversationId = 'notes';
    const { prepared } = await prepareAgentExecutionModelRequest(context, {
      conversationId, inputText: 'Read', stream: true, signal: new AbortController().signal,
    });
    expect(prepared.executionTools.map(tool => tool.name)).toEqual(['readNote', 'runToolScript']);
    for (const id of ['notes', 'writeNote', 'write-note']) expect(prepared.acceptsCall(id)).toBe(false);
    const run = createAgentToolLoopRunner(context);
    for await (const _ of run({ conversationId, runId: 'test-run', message: 'Read' })) { /* drain */ }
    expect(requests[0].tools).toEqual(prepared.request.tools);
    expect(storage.state.messages.find(message => message.role === 'tool')?.content)
      .toContain(toolDisclosure === 'script' ? 'excluded' : 'not available');
    expect(plugin).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});
