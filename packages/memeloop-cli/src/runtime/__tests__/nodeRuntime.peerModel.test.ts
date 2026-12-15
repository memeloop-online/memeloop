import { prepareModelRequest, type ResolvedAgentModelRoute, resolveExecutionModelRoute } from 'memeloop';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createNodeRuntime } from '../nodeRuntime.js';

it('mediates borrowed calls without registering an endpoint or requiring local credentials', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'memeloop-borrower-'));
  const selection = { ownerPeerId: 'owner', providerId: 'personal', modelId: 'logical' };
  const calls: number[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const remote: ResolvedAgentModelRoute = {
    ...selection,
    remote: true,
    wireModelId: 'wire',
    apiMode: 'responses',
    parameters: { maxOutputTokens: 100 },
    provider: {
      name: selection.providerId,
      async *chat(request) {
        calls.push(request.maxOutputTokens ?? 0);
        signals.push(request.signal);
        yield { type: 'text-delta', id: 'answer', text: 'borrowed' };
        yield { type: 'usage', inputTokens: 8, outputTokens: calls.length === 1 ? 3 : 31 };
      },
    },
  };
  const host = await createNodeRuntime({
    dataDir,
    localNodeId: 'executor',
    config: { providers: [], defaultModelConfig: selection },
    modelGateway: { loopBudget: { maxOutputTokens: 30 } },
    resolvePeerModelRoute: async () => remote,
  });
  try {
    expect(host.modelEndpointRegistrar).toBeUndefined();
    expect(host.providerRegistry.list()).toEqual([]);
    const route = await resolveExecutionModelRoute(host.context, {});
    const { request } = prepareModelRequest({ route, messages: [{ role: 'user', content: 'hello' }] });
    const collect = async () => {
      const chunks = [];
      const result = await route.provider.chat(request);
      if (typeof result !== 'object' || !(Symbol.asyncIterator in result)) throw new Error('expected streaming model');
      for await (const chunk of result) chunks.push(chunk);
      return chunks;
    };
    const chunks = await collect();
    expect(chunks).toContainEqual(expect.objectContaining({ text: 'borrowed' }));
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'usage', inputTokens: 8, outputTokens: 3 }));
    expect(calls).toEqual([30]);
    await expect(collect()).rejects.toMatchObject({ code: 'EXHAUSTED' });
    expect(signals[1]?.aborted).toBe(true);
    const cancellation = new AbortController();
    const stream = await route.provider.chat({ ...request, signal: cancellation.signal });
    if (typeof stream !== 'object' || !(Symbol.asyncIterator in stream)) throw new Error('expected streaming model');
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ text: 'borrowed' });
    cancellation.abort();
    expect(signals[2]?.aborted).toBe(true);
    await expect(iterator.next()).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(resolveExecutionModelRoute(host.context, { modelConfig: { ...selection, ownerPeerId: 'other' } })).rejects.toThrow('peer_model_selection_mismatch');
    expect(host.providerRegistry.list()).toEqual([]);
  } finally {
    await host.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
