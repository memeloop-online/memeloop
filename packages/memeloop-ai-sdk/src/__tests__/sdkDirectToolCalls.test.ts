import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { NoSuchToolError } from 'ai';
import { describe, expect, it, vi } from 'vitest';

import { configureLoopTestContext } from '../../../memeloop/src/__tests__/testLoopContext.js';
import { createTestStorage } from '../../../memeloop/src/__tests__/testStorage.js';
import { createAgentToolLoopRunner } from '../../../memeloop/src/loopAPI/agent-tool-loop/loop.js';
import { createAiSdkProvider } from '../provider.js';
import type { PortableLlmRequest } from 'memeloop/llm-providers';
import { SdkUndeclaredToolErrors, toPortableStreamParts } from '../sdkStreamTranslator.js';

const gateway = { name: 'run-tool-script', inputSchema: { type: 'object', properties: { source: { type: 'string' } } } };

// TidGi's Chat Completions mock sends a complete direct call in one SSE delta
// or as the assistant message. Only the HTTP boundary is mocked.
function mockProvider(name: string, args: string) {
  const requests: Array<{ stream?: boolean; tools: { function: { name: string } }[] }> = [];
  const compatible = createOpenAICompatible({
    name: 'mock',
    baseURL: 'https://example.invalid/v1',
    fetch: async (url, init) => {
      const body: (typeof requests)[number] = await new Request(url, init).json();
      requests.push(body);
      const base = { id: 'chatcmpl-test-1', created: 1, model: 'test-model' };
      const tool = { id: 'call-test-1', type: 'function', function: { name, arguments: args } };
      const first = requests.length === 1;
      const finishReason = first ? 'tool_calls' : 'stop';
      if (body.stream) {
        const chunk = (delta: object, reason: string | null) =>
          `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
        const delta = first ? { tool_calls: [{ index: 0, ...tool }] } : { content: 'Done' };
        return new Response(chunk({ role: 'assistant' }, null) + chunk(delta, finishReason) + 'data: [DONE]\n\n', {
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      const message = { role: 'assistant', ...(first ? { content: null, tool_calls: [tool] } : { content: 'Done' }) };
      return Response.json({
        ...base,
        object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    },
  });
  const provider = createAiSdkProvider({
    name: 'mock',
    apiMode: 'chat-completions',
    compatibleChat: true,
    createModel: () => compatible('test-model'),
  });
  async function collect(stream: boolean, overrides: Partial<PortableLlmRequest> = {}) {
    const parts = [];
    const response = await provider.chat({
      providerId: 'mock',
      logicalModelId: 'test-model',
      wireModelId: 'test-model',
      apiMode: 'chat-completions',
      messages: [{ role: 'user', content: 'Search' }],
      tools: [gateway],
      toolChoice: 'auto',
      stream,
      ...overrides,
    });
    if (typeof response === 'string' || !(Symbol.asyncIterator in response)) throw new Error('Expected portable model stream');
    for await (const part of response) parts.push(part);
    return parts;
  }
  return { requests, provider, collect };
}

describe.each([true, false])('OpenAI-compatible direct tool calls (stream=%s)', stream => {
  it.each(['wiki-search', 'ask-question'])('forwards %s once without advertising it or fabricating a result', async name => {
    const input = { query: 'Home' };
    const { collect, requests } = mockProvider(name, JSON.stringify(input));
    const parts = await collect(stream);
    expect(requests).toHaveLength(1);
    expect(Boolean(requests[0].stream)).toBe(stream);
    expect(requests[0].tools.map(tool => tool.function.name)).toEqual(['run-tool-script']);
    expect(parts.filter(part => part.type === 'tool-call' || part.type === 'tool-result')).toEqual([
      { type: 'tool-call', toolCallId: 'call-test-1', toolName: name, input },
    ]);
    expect(parts.slice(-2)).toMatchObject([{ type: 'usage' }, { type: 'finish', finishReason: 'tool-calls' }]);
  });

  it('preserves invalid gateway input errors and unknown-tool errors outside script discovery', async () => {
    const malformed = mockProvider('run-tool-script', '{broken').collect(stream);
    const native = mockProvider('wiki-search', '{}').collect(stream, { tools: [{ ...gateway, name: 'other' }] });
    if (stream) {
      await Promise.all([malformed, native].map(async response => {
        await expect(response).rejects.toMatchObject({ code: 'LLM_STREAM_UNEXPECTED_TOOL_RESULT' });
      }));
    } else {
      for (const response of [malformed, native]) {
        expect((await response).filter(part => part.type === 'tool-result')).toMatchObject([{ output: { type: 'error-text' } }]);
      }
    }
  });
});

it('matches only one SDK-generated companion, never a provider result, unrelated error or replay', () => {
  const tracker = new SdkUndeclaredToolErrors(NoSuchToolError);
  const identity = { toolCallId: 'test', toolName: 'wiki-search', input: {}, dynamic: true };
  const error = new NoSuchToolError({ toolName: identity.toolName, availableTools: ['run-tool-script'] });
  const call = { ...identity, type: 'tool-call', invalid: true, error };
  const companion = { ...identity, type: 'tool-error', error: String(error) };
  const unexpected = expect.objectContaining({ code: 'LLM_STREAM_UNEXPECTED_TOOL_RESULT' });
  expect(() => toPortableStreamParts(companion, tracker)).toThrowError(unexpected);
  toPortableStreamParts({ ...call, error: new Error(error.message) }, tracker);
  expect(() => toPortableStreamParts(companion, tracker)).toThrowError(unexpected);
  toPortableStreamParts(call, tracker);
  for (const change of [{ toolCallId: 'other' }, { toolName: 'other' }, { providerExecuted: true }, { input: {} }, { error: 'failed' }, { type: 'tool-result' }]) {
    expect(() => toPortableStreamParts({ ...companion, ...change }, tracker)).toThrowError(unexpected);
  }
  expect(toPortableStreamParts(companion, tracker)).toEqual([]);
  expect(() => toPortableStreamParts(companion, tracker)).toThrowError(unexpected);
});

it.each([false, true])('leaves direct-call authorization to the real conversation gate (disabled=%s)', async disabled => {
  const { provider, requests } = mockProvider('wiki-search', '{"query":"Home"}');
  const execute = vi.fn(async () => ({ result: 'Found Home' }));
  const storage = createTestStorage();
  const context = configureLoopTestContext({
    storage,
    localNodeId: 'node',
    llmProvider: provider,
    workflowCapabilities: { toolDisclosure: 'script' },
    tools: {
      registerTool: vi.fn(),
      listTools: () => ['run-tool-script'],
      hasTool: name => name === 'run-tool-script',
      getTool: () => undefined,
    },
    resolveAgentDefinition: async () => ({
      id: 'test:agent',
      name: 'Test',
      description: 'Test',
      version: '1',
      contributions: { prompts: [] },
      toolPolicy: { allowedTools: ['run-tool-script'], disabledTools: disabled ? ['wiki-search'] : [] },
    }),
    resolveConversationTools: async () => [{
      name: 'wiki-search',
      description: 'Read a wiki',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      execute,
    }],
  });
  const run = createAgentToolLoopRunner(context);
  for await (const _step of run({ conversationId: 'chat', runId: 'run', message: 'Search' })) { /* drain */ }
  expect(requests.map(request => request.tools.map(tool => tool.function.name))).toEqual([['run-tool-script'], ['run-tool-script']]);
  expect(execute).toHaveBeenCalledTimes(disabled ? 0 : 1);
  const results = storage.state.messages.filter(message => message.role === 'tool');
  expect(results).toHaveLength(1);
  expect(results[0].content).toContain(disabled ? 'Tool is not available for this turn: wiki-search' : 'Found Home');
});
