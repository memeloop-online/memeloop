import { expect, it, vi } from 'vitest';
import { createFetchLLMProvider, type ILLMProvider, type PortableLlmRequest } from '../../llm-providers.js';

const request: PortableLlmRequest = {
  providerId: 'custom', logicalModelId: 'alias', wireModelId: 'model', apiMode: 'responses',
  messages: [{ role: 'user', content: 'hello' }],
};

it('supports direct custom providers without a transport', async () => {
  const provider: ILLMProvider = { name: 'local', chat: input => input.wireModelId };
  expect(await provider.chat(request)).toBe('model');
});

it('uses host codecs and forwards cancellation', async () => {
  const signal = new AbortController().signal;
  const fetch = vi.fn(async () => new Response('answer'));
  const provider = createFetchLLMProvider({
    name: 'custom', fetch,
    encode: input => new Request('https://example.invalid/' + input.wireModelId),
    decode: response => response.text(),
  });
  expect(await provider.chat({ ...request, signal })).toBe('answer');
  expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.invalid/model' }), { signal });
});

it('reports the HTTP status without disclosing the body', async () => {
  const provider = createFetchLLMProvider({
    name: 'custom', fetch: async () => new Response('private', { status: 429 }),
    encode: () => new Request('https://example.invalid'), decode: response => response.text(),
  });
  await expect(provider.chat(request)).rejects.toMatchObject({ message: 'LLM HTTP 429', statusCode: 429 });
});

it('rejects a different provider before invoking the host codec', async () => {
  const encode = vi.fn(() => new Request('https://example.invalid'));
  const provider = createFetchLLMProvider({ name: 'custom', encode, decode: response => response.text() });
  await expect(provider.chat({ ...request, providerId: 'other' })).rejects.toThrow(/cannot handle/);
  expect(encode).not.toHaveBeenCalled();
});

it('validates each decoded stream part as it arrives', async () => {
  const provider = createFetchLLMProvider({
    name: 'custom', fetch: async () => new Response(),
    encode: () => new Request('https://example.invalid'),
    async *decode() {
      yield { type: 'text-delta' as const, id: 't', text: 'ok' };
      yield { type: 'text-delta' as const, id: '', text: 'bad' };
    },
  });
  const result = await provider.chat(request);
  if (typeof result === 'string' || !(Symbol.asyncIterator in result)) throw new Error('expected stream');
  const parts = result[Symbol.asyncIterator]();
  await expect(parts.next()).resolves.toMatchObject({ value: { text: 'ok' } });
  await expect(parts.next()).rejects.toThrow(/invalid text delta/);
});
