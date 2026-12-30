import { describe, expect, it, vi } from 'vitest';

import { configureLoopTestContext } from '../../../__tests__/testLoopContext.js';
import { createTestStorage } from '../../../__tests__/testStorage.js';
import type { AgentDefinition } from '../../../agent/types.js';
import type { PortableLlmRequest } from '../../../llm/request.js';
import type { PortableLlmStreamPart } from '../../../llm/response.js';
import { LoopRegistryImpl } from '../../registry.js';
import type { AgentToolLoopContext } from '../contracts.js';
import { createAgentToolLoopRunner } from '../directRunner.js';
import { prepareAgentExecutionModelRequest } from '../executionModelContext.js';

describe('tool selection at the request and dispatch boundaries', () => {
  it.each(
    [
      { toolDisclosure: 'native', scoped: false },
      { toolDisclosure: 'script', scoped: false },
      { toolDisclosure: 'native', scoped: true },
      { toolDisclosure: 'script', scoped: true },
    ] as const,
  )('denies a selected group and its aliases in $toolDisclosure mode (scoped=$scoped)', async ({ toolDisclosure, scoped }) => {
    const definition: AgentDefinition = {
      id: 'test:agent',
      name: 'Test',
      description: '',
      contributions: { prompts: [{ id: 'base', text: 'Use available tools.' }] },
      toolPolicy: {
        allowedTools: ['notes', 'writeNote', 'write-note', 'readNote', 'run-tool-script'],
        disabledTools: ['notes'],
        options: { notes: { approval: { mode: 'auto' } } },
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
        listTools: () => ['writeNote', 'write-note', 'readNote', 'run-tool-script'],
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
              const names = (await tools.search('note')).items.map(tool => tool.name);
              if (!names.includes('readNote') || names.includes('writeNote') || names.includes('write-note')) throw new Error('incorrect catalog');
              for (const id of ['writeNote', 'write-note']) {
                try { await tools.call(id, {}); } catch { continue; }
                throw new Error('unexpected dispatch');
              }
              return 'excluded';
            }`;
            if (toolDisclosure === 'script') {
              yield { type: 'tool-call', toolCallId: 'script', toolName: 'run-tool-script', input: { source } };
            }
            yield { type: 'tool-call', toolCallId: 'native', toolName: 'write-note', input: {} };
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
      conversationId,
      inputText: 'Read',
      stream: true,
      signal: new AbortController().signal,
    });
    expect(prepared.executionTools.map(tool => tool.name)).toEqual(['readNote', 'run-tool-script']);
    for (const id of ['notes', 'writeNote', 'write-note']) expect(prepared.acceptsCall(id)).toBe(false);
    const registry = new LoopRegistryImpl();
    registry.registerLoop({
      id: 'agent-tool-loop',
      name: 'Scoped test',
      description: '',
      createRunner(raw) {
        const scopedContext = raw as unknown as AgentToolLoopContext;
        expect(scopedContext.tools.getToolCallNames?.('notes')).toEqual([]);
        expect(scopedContext.tools.listTools()).toEqual(['readNote', 'run-tool-script']);
        for (const name of ['writeNote', 'write-note']) {
          expect(scopedContext.tools.getTool(name)).toBeUndefined();
          expect(scopedContext.tools.canCallFromScript?.(name)).toBe(false);
        }
        return createAgentToolLoopRunner(scopedContext);
      },
    });
    const run = scoped ? registry.createRunnerForProfile(definition, { ...context })! : createAgentToolLoopRunner(context);
    for await (const _ of run({ conversationId, runId: 'test-run', message: 'Read' })) { /* drain */ }
    expect(requests[0].tools).toEqual(prepared.request.tools);
    const results = storage.state.messages.filter(message => message.role === 'tool').map(message => message.content);
    expect(results).toContainEqual(expect.stringContaining('not available for this turn: write-note'));
    if (toolDisclosure === 'script') expect(results).toContainEqual(expect.stringContaining('excluded'));
    expect(plugin).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});
