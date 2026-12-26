import type { Stream } from '@libp2p/interface';
import { AGENT_DEVICE_RPC_METHODS, CONVERSATION_TOOLS_RPC_METHODS, encodeJsonFrame, LIBP2P_RPC_RESPONSE_TYPE, type MemeLoopDuplexStream } from 'memeloop/device-network/portable';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendRpc } from '../network/peerRequests.js';
import { handleRpcStream } from '../network/rpcStreamHandler.js';
import { wrapStream } from '../network/streamIO.js';

function call(method: string, response: (frame: Uint8Array) => AsyncIterable<Uint8Array>, signal?: AbortSignal) {
  let id: string;
  const stream: MemeLoopDuplexStream = {
    async sink(source) {
      for await (const chunk of source) id = JSON.parse(new TextDecoder().decode(chunk.subarray(4))).id;
    },
    source: {
      async *[Symbol.asyncIterator]() {
        yield* response(encodeJsonFrame({ type: LIBP2P_RPC_RESPONSE_TYPE, id, ok: true, result: 'done' }));
      },
    },
    abort: vi.fn(),
    close: vi.fn(async () => {}),
  };
  const result = sendRpc({ openStream: async () => stream }, 'peer', method, {}, { signal });
  return { result, stream };
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

describe('RPC operation lifetime vs frame deadlines', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    AGENT_DEVICE_RPC_METHODS.runTurn,
    CONVERSATION_TOOLS_RPC_METHODS.execute,
    CONVERSATION_TOOLS_RPC_METHODS.child,
    CONVERSATION_TOOLS_RPC_METHODS.invokeHook,
  ])('waits for %s before timing the fragmented reply', async method => {
    vi.useFakeTimers();
    const { result, stream } = call(method, async function*(frame) {
      await delay(15 * 60_000);
      yield frame.subarray(0, 2);
      await delay(100);
      yield frame.subarray(2);
    });
    const assertion = expect(result).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 100);
    await assertion;
    expect(stream.abort).not.toHaveBeenCalled();
    expect(stream.close).toHaveBeenCalledOnce();
  });

  it('keeps the initial idle timeout for directory RPCs', async () => {
    vi.useFakeTimers();
    const { result } = call(AGENT_DEVICE_RPC_METHODS.getDefinitions, async function*(frame) {
      await delay(11_000);
      yield frame;
    });
    const assertion = expect(result).rejects.toMatchObject({ code: 'IDLE_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });

  it('rejects a legacy directory in the raw transport before exposing it to the caller', async () => {
    const { result } = call(AGENT_DEVICE_RPC_METHODS.getDefinitions, async function*(frame) {
      const response = JSON.parse(new TextDecoder().decode(frame.subarray(4)));
      response.result = { definitions: [{ id: 'agent', name: 'Agent', description: '', version: '1', systemPrompt: 'private', tools: [] }] };
      yield encodeJsonFrame(response);
    });
    await expect(result).rejects.toThrow('response.definitions');
  });

  it.each([['IDLE_TIMEOUT', 11_000], ['TOTAL_TIMEOUT', 8_000]] as const)(
    'enforces %s once an execution reply starts',
    async (code, interval) => {
      vi.useFakeTimers();
      const { result, stream } = call(AGENT_DEVICE_RPC_METHODS.runTurn, async function*(frame) {
        await delay(40_000);
        for (const byte of frame) {
          yield Uint8Array.of(byte);
          await delay(interval);
        }
      });
      const assertion = expect(result).rejects.toMatchObject({ code });
      await vi.advanceTimersByTimeAsync(70_000);
      await assertion;
      expect(stream.abort).toHaveBeenCalledOnce();
    },
  );

  it('honours an explicit stop even if the reply iterator never wakes', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { result, stream } = call(AGENT_DEVICE_RPC_METHODS.runTurn, async function*(frame) {
      await new Promise<void>(() => {});
      yield frame;
    }, controller.signal);
    const reason = new Error('run_stopped');
    const assertion = expect(result).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(stream.abort).toHaveBeenCalledOnce();
  });

  it('does not start work after the peer disconnected during authorization', async () => {
    const events = new EventTarget();
    const rpcHandler = vi.fn();
    const stream = Object.assign(events, {
      abort: vi.fn(),
      close: vi.fn(async () => {}),
      send: vi.fn(),
      async *[Symbol.asyncIterator]() {
        yield encodeJsonFrame({
          type: 'memeloop-rpc-request-v2',
          id: 'request-1',
          method: AGENT_DEVICE_RPC_METHODS.getDefinitions,
          params: {},
        });
      },
    }) as unknown as Stream;
    const canOpenProtocol = vi.fn(async () => {
      events.dispatchEvent(new Event('close'));
      return true;
    });
    await handleRpcStream({ authorizer: { canOpenProtocol }, options: { rpcHandler } }, stream, 'peer');
    expect(canOpenProtocol).toHaveBeenCalledOnce();
    expect(rpcHandler).not.toHaveBeenCalled();
    expect(stream.send).not.toHaveBeenCalled();
  });

  it('keeps cancellation wired after a remote half-close', async () => {
    const raw = Object.assign(new EventTarget(), {
      abort: vi.fn(),
      async *[Symbol.asyncIterator]() {
        yield Uint8Array.of(1);
      },
    });
    const controller = new AbortController();
    const stream = wrapStream(raw as unknown as Stream, controller.signal);
    for await (const chunk of stream.source) expect(chunk[0]).toBe(1);
    expect(stream.signal?.aborted).toBe(false);
    controller.abort(new Error('device_network_stopped'));
    expect(stream.signal?.aborted).toBe(true);
    expect(raw.abort).toHaveBeenCalledOnce();
  });

  it('releases a model sink blocked on the next token when its peer resets', async () => {
    const raw = Object.assign(new EventTarget(), { abort: vi.fn(), send: vi.fn() });
    const stream = wrapStream(raw as unknown as Stream);
    const release = vi.fn(async () => ({ done: true as const, value: undefined }));
    const writing = stream.sink({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
        return: release,
      }),
    });
    const error = new Error('remote_reset');
    raw.dispatchEvent(Object.assign(new Event('close'), { error }));
    await expect(writing).rejects.toBe(error);
    expect(release).toHaveBeenCalledOnce();
    expect(raw.abort).not.toHaveBeenCalled();
    expect(raw.send).not.toHaveBeenCalled();
  });

  it('drains buffered response bytes even when the transport has already closed cleanly', async () => {
    const raw = Object.assign(new EventTarget(), {
      async *[Symbol.asyncIterator]() {
        yield Uint8Array.of(42);
      },
    });
    const stream = wrapStream(raw as unknown as Stream);
    raw.dispatchEvent(new Event('close'));
    const iterator = stream.source[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: Uint8Array.of(42) });
    expect((await iterator.next()).done).toBe(true);
  });
});
