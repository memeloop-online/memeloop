import { describe, expect, it, vi } from 'vitest';
import type { ProviderAccountConfig } from '../../llm/providerAccount.js';
import type { PortableLlmRequest } from '../../llm/request.js';
import { streamLlm } from '../../loopAPI/agent-tool-loop/llmStream.js';
import { AgentRunFailure, createAgentRunError } from '../../runState.js';
import type { ILLMProvider } from '../../types.js';
import { createDeviceModelProvider, createDeviceModelStreamHandler, DEVICE_MODEL_PROTOCOL, listDeviceModelAccounts, requestConversationModel } from '../deviceModel.js';
import { decodeModelRequest, encodeModelRequest } from '../deviceModelWire.js';
import { createJsonFrameReader, encodeJsonFrames } from '../jsonFrame.js';
import type { MemeLoopDuplexStream } from '../types.js';

const model = { modelId: 'alias', wireModelId: 'native', apiMode: 'responses' } as const;
const request: PortableLlmRequest = {
  providerId: 'host',
  logicalModelId: model.modelId,
  wireModelId: model.wireModelId,
  apiMode: model.apiMode,
  messages: [{ role: 'user', content: 'test' }],
};
const account: ProviderAccountConfig = {
  providerId: 'host',
  providerType: 'openai-compatible',
  baseUrl: 'https://private.invalid/v1',
  secretRef: 'private-ref',
  models: [{
    ...model,
    limit: { context: 8192 },
    requestDefaults: { temperature: 0.4, providerOptions: { vendor: { value: 'private-option' } } },
  }],
  catalogProvider: {
    id: 'host',
    name: 'Display provider',
    env: ['PRIVATE_ENV'],
    api: 'https://private.invalid',
    npm: 'private-package',
    doc: 'https://private.invalid/docs',
    parameterDefaults: { temperature: true },
    models: ['alias', 'private-unlisted'].map(id => ({ id, name: id, attachment: true, reasoning: true, toolCall: true })),
  },
};
const finish = { type: 'finish', finishReason: 'stop' } as const;
const operation = { operation: 'chat', request };

async function collect<T>(parts: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const part of parts) values.push(part);
  return values;
}

function streamWith(...frames: unknown[]) {
  const sent: unknown[] = [];
  const stream: MemeLoopDuplexStream = {
    source: encodeJsonFrames(frames),
    async sink(source) {
      sent.push(...await collect(createJsonFrameReader(source, { idleTimeoutMs: 1000, totalTimeoutMs: 1000, maxPayloadBytes: 65536 })));
    },
    abort: vi.fn(),
    close: vi.fn(async () => {}),
  };
  return { stream, sent };
}

function owner(provider: ILLMProvider) {
  const resolveLocal = vi.fn(async () => ({
    ...model,
    provider,
    providerId: 'host',
    parameters: {},
    requestDefaults: { providerOptions: { vendor: { value: 'owner-only' } } },
  }));
  return {
    resolveLocal,
    handler: createDeviceModelStreamHandler({
      isSharedWith: id => id === 'permitted',
      listAccounts: async () => [account, { ...account, enabled: false }, { ...account, ownerPeerId: 'elsewhere' }],
      resolveLocal,
    }),
  };
}

describe('device model protocol', () => {
  it('allows 126s before the first frame and 15min between frames on both sides', async () => {
    vi.useFakeTimers();
    try {
      async function* slowParts() {
        for (const silence of [126_000, 900_000]) {
          await new Promise(resolve => setTimeout(resolve, silence));
          yield { type: 'text-delta' as const, id: 'a', text: 'part' };
        }
        yield finish;
      }
      const incoming = streamWith(operation);
      incoming.stream.sink = async source => {
        await collect(source);
      };
      const { handler } = owner({ name: 'host', chat: slowParts });
      const serving = handler({ remotePeerId: 'permitted', stream: incoming.stream });
      const outgoing = streamWith();
      const provider = createDeviceModelProvider({
        openStream: async () => ({ ...outgoing.stream, source: encodeJsonFrames(slowParts()) }),
      }, 'owner', 'host');
      const consuming = collect(streamLlm(provider, request));
      await vi.advanceTimersByTimeAsync(1_026_001);
      await serving;
      expect(await consuming).toHaveLength(3);
      expect(incoming.stream.abort).not.toHaveBeenCalled();
      expect(outgoing.stream.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['directory', 'partial header', 'partial payload', 'disconnect', 'cancel'])('ends a blocked %s read', async mode => {
    vi.useFakeTimers();
    try {
      const peer = new AbortController();
      const caller = new AbortController();
      const { stream } = streamWith();
      async function* blocked() {
        if (mode === 'partial header') yield Uint8Array.of(0);
        if (mode === 'partial payload') yield Uint8Array.of(0, 0, 0, 10, 123);
        await new Promise<never>(() => {});
      }
      const network = { openStream: async () => ({ ...stream, source: blocked(), signal: peer.signal }) };
      const pending = mode === 'directory'
        ? listDeviceModelAccounts(network, 'owner')
        : collect(streamLlm(createDeviceModelProvider(network, 'owner', 'host'), { ...request, signal: caller.signal }));
      const failed = expect(pending).rejects.toThrow(mode === 'cancel' ? 'stopped' : 'device_model_unavailable');
      await vi.advanceTimersByTimeAsync(mode === 'directory' ? 10_001 : mode.startsWith('partial') ? 90_001 : 900_000);
      if (mode === 'disconnect') peer.abort(new Error('reset'));
      if (mode === 'cancel') caller.abort(new Error('stopped'));
      await failed;
      expect(stream.abort).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  const privateId = `wiki-local-${'a'.repeat(64)}`;
  const selection = { conversationId: 'wiki', providerId: privateId, modelId: model.modelId };

  it('never advertises or serves scoped providers through ordinary account sharing', async () => {
    const resolveLocal = vi.fn();
    const handler = createDeviceModelStreamHandler({
      isSharedWith: () => true,
      listAccounts: async () => [{ ...account, providerId: privateId }],
      resolveLocal,
    });
    const directory = streamWith({ operation: 'list' });
    await handler({ remotePeerId: 'peer', stream: directory.stream });
    expect(directory.sent).toEqual([[]]);
    const generic = streamWith({ operation: 'chat', request: { ...request, providerId: privateId } });
    await expect(handler({ remotePeerId: 'peer', stream: generic.stream })).rejects.toThrow('device_model_unavailable');
    expect(resolveLocal).not.toHaveBeenCalled();
  });

  it('preflights just one route, never accepts private fields or substitutes another conversation', async () => {
    const response = { ...selection, ...model };
    const stream = streamWith(response);
    expect(await requestConversationModel({ openStream: async () => stream.stream }, 'owner', selection)).toEqual(model);
    expect(stream.sent).toEqual([{ operation: 'resolve-conversation', ...selection }]);
    for (const fields of [{ conversationId: 'other' }, { modelId: 'other' }, { baseUrl: 'private' }, { secretRef: 'private' }]) {
      const openStream = async () => streamWith({ ...response, ...fields }).stream;
      await expect(requestConversationModel({ openStream }, 'owner', selection)).rejects.toThrow('device_model_unavailable');
    }
  });

  it('requires a pairing, matching conversation cache, run and local route before scoped inference', async () => {
    const chat = vi.fn(async function*(_input: PortableLlmRequest) {
      yield finish;
    });
    const route = { ...model, providerId: privateId, provider: { name: privateId, chat }, parameters: {} };
    const resolve = vi.fn(async () => ({ ...route, remote: false }));
    const listAccounts = vi.fn(async () => []);
    const handler = createDeviceModelStreamHandler({
      isSharedWith: () => false,
      conversation: { isPaired: id => id === 'executor', resolve },
      listAccounts,
      resolveLocal: vi.fn(),
    });
    const scoped = { ...request, providerId: privateId, conversationId: 'wiki' };
    const frame = { operation: 'chat-conversation', conversationId: 'wiki', runId: 'run', request: encodeModelRequest(scoped) };
    const handle = (value: unknown, remotePeerId = 'executor') => handler({ remotePeerId, stream: streamWith(value).stream });
    await expect(handle(frame, 'unknown')).rejects.toThrow();
    await expect(handle({ ...frame, runId: '' })).rejects.toThrow();
    await expect(handle({ ...frame, conversationId: 'other' })).rejects.toThrow();
    await expect(handle({ ...frame, requestPeerId: 'owner' })).rejects.toThrow();
    await expect(handle({ ...frame, request: encodeModelRequest({ ...scoped, providerId: 'normal' }) })).rejects.toThrow();
    expect(resolve).not.toHaveBeenCalled();
    resolve.mockResolvedValueOnce({ ...route, remote: true });
    await expect(handle(frame)).rejects.toThrow();
    await expect(handle({ ...frame, request: encodeModelRequest({ ...scoped, wireModelId: 'wrong' }) })).rejects.toThrow();
    expect(chat).not.toHaveBeenCalled();
    await handle(frame);
    expect(resolve).toHaveBeenLastCalledWith(expect.objectContaining({ ...selection, remotePeerId: 'executor', runId: 'run' }));
    expect(chat).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'wiki' }));
    expect(listAccounts).not.toHaveBeenCalled();
  });

  it('discloses only enabled local route metadata and capabilities, on both sides', async () => {
    const { stream, sent } = streamWith({ operation: 'list' });
    const { handler, resolveLocal } = owner({ name: 'host', chat: vi.fn() });
    await handler({ remotePeerId: 'permitted', stream });
    expect(resolveLocal).not.toHaveBeenCalled();
    expect(JSON.stringify(sent)).not.toMatch(/private|secretRef|baseUrl|providerOptions|ownerPeerId/iu);
    const outbound = streamWith([account]);
    const openStream = vi.fn(async () => outbound.stream);
    const result = await listDeviceModelAccounts({ openStream }, 'owner');
    expect(openStream).toHaveBeenCalledWith('owner', DEVICE_MODEL_PROTOCOL, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(sent).toEqual([result]);
    expect(result[0]?.catalogProvider).toMatchObject({ name: 'Display provider', env: [], models: [{ id: 'alias', toolCall: true }] });
    expect(result[0]?.models).toEqual([{ ...model, limit: { context: 8192 }, requestDefaults: { temperature: 0.4 } }]);
  });

  it('keeps native binary data and tool JSON distinct and never sends host options or local identifiers', async () => {
    const parts = [
      { type: 'text-delta', id: 'a', text: 'answer' },
      { type: 'usage', inputTokens: 3, outputTokens: 1 },
      finish,
    ];
    const outgoing = streamWith(...parts);
    const provider = createDeviceModelProvider({ openStream: async () => outgoing.stream }, 'owner', 'host');
    const messages: PortableLlmRequest['messages'] = [
      { role: 'user', content: [{ type: 'image', data: { type: 'bytes', bytes: new Uint8Array([0, 255, 4]) } }] },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 't', toolName: 'find', input: { type: 'bytes', bytes: 'not a file' } }] },
    ];
    // SHA-256 of the UTF-8 ID, checked independently of the transport implementation.
    const cacheKey = 'eb9822829390271bb2b98f021ed4691fa74bd70f76edf20021cdc2472c460247';
    const actual = await collect(streamLlm(provider, {
      ...request,
      messages,
      conversationId: 'private-id-会话',
      providerOptions: { vendor: { token: 'private' } },
      signal: new AbortController().signal,
    }));
    expect(actual).toEqual(parts);
    expect(JSON.stringify(outgoing.sent)).not.toMatch(/private|providerOptions|signal|conversationId|conversationCacheKey/u);
    expect(outgoing.sent).toMatchObject([{ request: { cacheKey } }]);
    const chat = vi.fn(async function*(input: PortableLlmRequest) {
      expect(input.conversationId).toBeUndefined();
      expect(input.conversationCacheKey).toBe(cacheKey);
      expect(input.messages).toEqual(messages);
      expect(input.providerOptions).toEqual({ vendor: { value: 'owner-only' } });
      yield finish;
    });
    const incoming = streamWith(...outgoing.sent);
    await owner({ name: 'host', chat }).handler({ remotePeerId: 'permitted', stream: incoming.stream });
    expect(chat).toHaveBeenCalledOnce();
    expect(incoming.sent).toEqual([finish]);
  });

  it('accepts requests without cache metadata, but refuses invalid hashes, aliases and second hops', () => {
    expect(encodeModelRequest(request)).toEqual(request);
    expect(decodeModelRequest(request)).toEqual(request);
    const cacheKey = 'ab'.repeat(32);
    for (const invalid of [null, 1, {}, '', 'private-id', cacheKey.slice(1), `${cacheKey}0`, cacheKey.toUpperCase(), 'g'.repeat(64)]) {
      expect(() => decodeModelRequest({ ...request, cacheKey: invalid })).toThrow('invalid portable LLM conversationCacheKey');
    }
    for (const fields of [{ conversationId: 'private-id' }, { conversationCacheKey: cacheKey }, { providerOptions: {} }]) {
      expect(() => decodeModelRequest({ ...request, cacheKey, ...fields })).toThrow('invalid_model_request');
    }
    const received = decodeModelRequest({ ...request, cacheKey });
    expect(() => encodeModelRequest(received)).toThrow('invalid_model_request');
    expect(() => encodeModelRequest({ ...received, conversationId: 'private-id' })).toThrow('invalid portable LLM conversationCacheKey');
  });

  it('rejects unapproved callers, forged routes, private options, extra requests and provider-local references before inference', async () => {
    const chat = vi.fn();
    const { handler } = owner({ name: 'host', chat });
    for (
      const [remotePeerId, ...frames] of [
        ['unknown', operation],
        ['permitted', { operation: 'chat', request: { ...request, wireModelId: 'other' } }],
        ['permitted', { operation: 'chat', request: { ...request, providerOptions: {} } }],
        ['permitted', operation, operation],
      ] as const
    ) {
      const { stream } = streamWith(...frames);
      await expect(handler({ remotePeerId, stream })).rejects.toThrow('device_model_unavailable');
      expect(stream.abort).toHaveBeenCalledOnce();
    }
    expect(chat).not.toHaveBeenCalled();
    const media = { ...request, messages: [{ role: 'user', content: [{ type: 'image', data: { type: 'url', url: 'https://example.invalid' } }] }] };
    expect(() => decodeModelRequest(media)).toThrow();
    expect(() => encodeModelRequest(media as PortableLlmRequest)).toThrow();
  });

  it('preserves a denied model selection without forwarding the owner’s settings or diagnostics', async () => {
    const incoming = streamWith(operation);
    const provider = {
      name: 'host',
      chat() {
        throw new AgentRunFailure(createAgentRunError({
          code: 'MODEL_NOT_FOUND',
          messageKey: 'agent.run.error.modelNotFound',
          retryable: false,
          diagnosticId: 'owner-diagnostic',
          providerId: 'host',
          modelId: 'alias',
          settingTarget: { kind: 'model', providerId: 'host', modelId: 'alias' },
        }));
      },
    };
    await owner(provider).handler({ remotePeerId: 'permitted', stream: incoming.stream });
    expect(incoming.sent).toEqual([{ type: 'model-error', code: 'MODEL_NOT_FOUND' }]);
    const client = createDeviceModelProvider({ openStream: async () => streamWith(...incoming.sent).stream }, 'owner', 'host');
    await expect(collect(streamLlm(client, request))).rejects.toMatchObject({
      agentRunError: { code: 'MODEL_NOT_FOUND', retryable: false },
    });
  });

  it('does not re-forward an incoming inference, and does not expose provider diagnostics', async () => {
    const openStream = vi.fn();
    const remote = createDeviceModelProvider({ openStream }, 'third', 'host');
    const failed = {
      name: 'host',
      chat() {
        throw new Error('private endpoint and token');
      },
    };
    for (const provider of [remote, failed]) {
      const { stream, sent } = streamWith(operation);
      await expect(owner(provider).handler({ remotePeerId: 'permitted', stream })).rejects.toThrow(/^device_model_unavailable$/u);
      expect(sent).toEqual([]);
      expect(stream.abort).toHaveBeenCalledWith(new Error('device_model_unavailable'));
    }
    expect(openStream).not.toHaveBeenCalled();
  });

  it('releases an in-flight host lookup immediately on revocation even when the host has no cancellation API', async () => {
    const { stream, sent } = streamWith(operation);
    const { handler, resolveLocal } = owner({ name: 'host', chat: vi.fn() });
    let started: () => void = () => {};
    const ready = new Promise<void>(resolve => {
      started = resolve;
    });
    resolveLocal.mockImplementationOnce(() => {
      started();
      return new Promise(() => {});
    });
    const pending = handler({ remotePeerId: 'permitted', stream });
    await ready;
    handler.revoke('permitted');
    await expect(pending).rejects.toThrow('device_model_unavailable');
    expect(sent).toEqual([]);
    expect(stream.abort).toHaveBeenCalledOnce();
    expect(stream.close).toHaveBeenCalledOnce();
  });

  it('does not reset a normally closed stream when both halves have finished', async () => {
    const { stream } = streamWith({ operation: 'list' });
    const ended = new AbortController();
    stream.signal = ended.signal;
    const write = stream.sink.bind(stream);
    stream.sink = async frames => {
      await write(frames);
      ended.abort();
    };
    await owner({ name: 'host', chat: vi.fn() }).handler({ remotePeerId: 'permitted', stream });
    expect(stream.abort).not.toHaveBeenCalled();
  });

  it('aborts a late directory dial without sending a request after its caller has cancelled', async () => {
    const { stream, sent } = streamWith([]);
    const caller = new AbortController();
    let finishDial: (value: MemeLoopDuplexStream) => void = () => {};
    const opening = new Promise<MemeLoopDuplexStream>(resolve => {
      finishDial = resolve;
    });
    const directory = listDeviceModelAccounts({ openStream: () => opening }, 'owner', caller.signal);
    caller.abort(new Error('cancelled'));
    await expect(directory).rejects.toThrow('cancelled');
    finishDial(stream);
    await Promise.resolve();
    expect(stream.abort).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
  });

  it('fails closed on truncated streams, injected tool results and duplicate terminal parts', async () => {
    for (
      const frames of [
        [{ type: 'text-delta', id: 't', text: 'incomplete' }],
        [{ type: 'tool-result', toolCallId: '1', toolName: 'find', output: { type: 'text', value: 'not allowed' } }, finish],
        [finish, finish],
        [{ type: 'usage' }, { type: 'usage' }, finish],
      ]
    ) {
      const { stream } = streamWith(...frames);
      const provider = createDeviceModelProvider({ openStream: async () => stream }, 'owner', 'host');
      await expect(collect(streamLlm(provider, request))).rejects.toThrow();
    }
  });
});
