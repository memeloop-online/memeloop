import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { expect, it } from 'vitest';
import { createFetchLLMProvider, resolveFetchLLMCallSettings } from '../fetchProvider.js';
import type { PortableLlmRequest } from '../request.js';

const request: PortableLlmRequest = {
  providerId: 'wiki-local-notes',
  apiMode: 'chat-completions',
  logicalModelId: 'chat',
  wireModelId: 'gpt-6-luna',
  stream: false,
  conversationId: 'chat-a',
  messages: [{ role: 'user', content: 'Hello' }],
  tools: [{ name: 'inspect', description: 'Read', inputSchema: { type: 'object', properties: {} } }],
};

it('keeps a shared conversation key across mobile, desktop and Responses wire requests', async () => {
  const bodies: Array<{ prompt_cache_key: string; tools: unknown; messages?: unknown[]; input?: unknown[] }> = [];
  const sdk = {
    apiKey: 'test',
    baseURL: 'https://example.invalid/v1',
    fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
      const httpRequest = new Request(url, init);
      bodies.push(await httpRequest.json());
      return Response.json(
        httpRequest.url.endsWith('/responses')
          ? { id: 'resp_1', created_at: 1, model: request.wireModelId, output: [], status: 'completed', usage: { input_tokens: 1, output_tokens: 0 } }
          : { choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] },
      );
    },
  };
  const openai = createOpenAI(sdk);
  const astra = createFetchLLMProvider({ name: request.providerId, apiMode: 'responses', createModel: id => openai.responses(id!) });
  for (const reasoningEffort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
    await astra.chat({ ...request, wireModelId: 'account/gpt-6.3-astra', apiMode: 'responses', reasoningEffort });
    expect(bodies.pop()).toMatchObject({ reasoning: { effort: reasoningEffort }, prompt_cache_key: expect.any(String) });
  }
  const compatible = createOpenAICompatible({ ...sdk, name: request.providerId });
  for (const route of ['chat', 'compatible', 'responses']) {
    const apiMode = route === 'responses' ? 'responses' : 'chat-completions';
    const provider = createFetchLLMProvider({
      name: request.providerId,
      apiMode,
      compatibleChat: route === 'compatible',
      createModel: () => route === 'compatible' ? compatible(request.wireModelId) : openai[route === 'chat' ? 'chat' : 'responses'](request.wireModelId),
    });
    await provider.chat({ ...request, apiMode });
    await provider.chat({ ...request, apiMode, messages: [...request.messages, { role: 'assistant', content: 'OK' }, { role: 'user', content: 'Continue' }] });
    const [first, next] = bodies.slice(-2);
    expect(next.tools).toEqual(first.tools);
    expect((next.messages ?? next.input)?.slice(0, 1)).toEqual(first.messages ?? first.input);
    const { conversationId: _private, ...remote } = request;
    await provider.chat({ ...remote, apiMode, conversationCacheKey: first.prompt_cache_key });
  }
  expect(bodies).toHaveLength(9);
  expect(bodies[0].prompt_cache_key).toMatch(/^[a-f0-9]{64}$/);
  expect(new Set(bodies.map(body => body.prompt_cache_key)).size).toBe(1);
  const settings = (extra: Partial<PortableLlmRequest>) => resolveFetchLLMCallSettings({ ...request, ...extra }, 'openai.chat').providerOptions;
  expect(settings({ conversationId: 'chat-b' })?.openai.promptCacheKey).not.toEqual(bodies[0].prompt_cache_key);
  expect(settings({ conversationId: undefined })).toBeUndefined();
  const providerOptions = { openai: { promptCacheKey: 'explicit', store: false } };
  expect(settings({ providerOptions })).toEqual(providerOptions);
  const remote = { ...request, conversationId: undefined, conversationCacheKey: bodies[0].prompt_cache_key };
  expect(settings({ ...remote, providerOptions })).toEqual(providerOptions);
  expect(() => settings({ conversationCacheKey: remote.conversationCacheKey })).toThrow('invalid portable LLM conversationCacheKey');
  expect(() => settings({ ...remote, conversationCacheKey: 'invalid' })).toThrow('invalid portable LLM conversationCacheKey');
  expect(resolveFetchLLMCallSettings(remote, 'anthropic.messages').providerOptions).toBeUndefined();
  expect(resolveFetchLLMCallSettings(request, 'anthropic.messages').providerOptions).toBeUndefined();

  const accountOptions = {
    'wiki-local-notes': { prompt_cache_key: 'explicit', store: false },
    wikiLocalNotes: { store: true },
    other: { keep: true },
  };
  const configured = { ...request, reasoningEffort: 'high' as const, providerOptions: accountOptions };
  expect(resolveFetchLLMCallSettings(configured, 'wiki-local-notes.chat', true).providerOptions).toEqual({
    wikiLocalNotes: { prompt_cache_key: 'explicit', reasoningEffort: 'high', store: true },
    other: { keep: true },
  });
  await createFetchLLMProvider({
    name: request.providerId,
    apiMode: request.apiMode,
    compatibleChat: true,
    createModel: () => compatible(request.wireModelId),
  }).chat(configured);
  expect(bodies.at(-1)).toMatchObject({ prompt_cache_key: 'explicit', reasoning_effort: 'high', store: true });
});
