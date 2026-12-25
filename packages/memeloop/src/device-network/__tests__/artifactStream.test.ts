import { describe, expect, it, vi } from 'vitest';
import * as portable from '../../device-network-portable.js';
import * as mobile from '../../mobile.js';
import { AGENT_DEVICE_RPC_METHODS, assertAgentDeviceRpcRequest } from '../agentDeviceRpc.js';
import { ARTIFACT_STREAM_CHUNK_BYTES, ARTIFACT_STREAM_PROTOCOL, createArtifactStreamHandler, readArtifactStream } from '../artifactStream.js';
import { encodeJsonFrames } from '../jsonFrame.js';
import type { MemeLoopDuplexStream } from '../types.js';

const request = { sessionId: 'session-1', artifactId: 'sha256:abc', byteLength: 3, offset: 0 };
async function* chunks(...values: Uint8Array[]) {
  yield* values;
}
async function collect(source: AsyncIterable<Uint8Array>) {
  const result = [];
  for await (const value of source) result.push(value);
  return result;
}
function mockStream(source: AsyncIterable<Uint8Array>) {
  const sent: Uint8Array[] = [];
  const stream = {
    source,
    async sink(input) {
      for await (const bytes of input) sent.push(bytes);
    },
    abort: vi.fn(),
    close: vi.fn(),
  } satisfies MemeLoopDuplexStream;
  return { stream, sent, openStream: vi.fn(async () => stream) };
}

describe('artifact reader', () => {
  it('is available from the mobile and portable device-network entries', () => {
    for (const entry of [mobile, portable]) {
      expect(entry.ARTIFACT_STREAM_PROTOCOL).toBe(ARTIFACT_STREAM_PROTOCOL);
      expect(entry.readArtifactStream).toBe(readArtifactStream);
    }
  });

  it('uses the same opaque session ID rules as conversation attachment RPC', async () => {
    const allowed = ['会话/设备:组 1', '会'.repeat(512)];
    for (const sessionId of [...allowed, 'abc ', ' abc', 'a\nb', 'a\u007Fb', 'a\0b', 'a'.repeat(513), '']) {
      const input = { conversationId: sessionId, contentHash: request.artifactId };
      const validate = () => {
        assertAgentDeviceRpcRequest(AGENT_DEVICE_RPC_METHODS.getAttachmentChunk, input);
      };
      const network = mockStream(chunks(Uint8Array.of(1, 1, 2, 3)));
      const result = collect(readArtifactStream(network, 'peer', { ...request, sessionId }));
      if (allowed.includes(sessionId)) {
        expect(validate).not.toThrow();
        await expect(result).resolves.toEqual([Uint8Array.of(1, 2, 3)]);
      } else {
        expect(validate).toThrow();
        await expect(result).rejects.toThrow('invalid_artifact_stream_request');
        expect(network.openStream).not.toHaveBeenCalled();
      }
    }
  });

  it('sends one bounded request and delivers raw bytes regardless of stream segmentation', async () => {
    const network = mockStream(chunks(Uint8Array.of(1, 0), Uint8Array.of(255, 128)));
    const result = await collect(readArtifactStream(network, 'peer', request));
    expect(result).toEqual([Uint8Array.of(0), Uint8Array.of(255, 128)]);
    expect(network.openStream).toHaveBeenCalledWith('peer', ARTIFACT_STREAM_PROTOCOL, { signal: expect.any(AbortSignal) });
    expect(network.sent).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode(network.sent[0].subarray(4)))).toEqual(request);
    expect(network.stream.abort).not.toHaveBeenCalled();
  });

  it('requires positive acknowledgement even for zero remaining bytes', async () => {
    const resumed = { ...request, offset: request.byteLength };
    await expect(collect(readArtifactStream(mockStream(chunks(Uint8Array.of(1))), 'peer', resumed))).resolves.toEqual([]);
    await expect(collect(readArtifactStream(mockStream(chunks()), 'peer', resumed))).rejects.toThrow('truncated');
  });

  it.each(
    [
      [Uint8Array.of(0), 'denied'],
      [Uint8Array.of(1, 1, 2), 'truncated'],
      [Uint8Array.of(1, 2, 3, 4, 5), 'overflow'],
    ] as const,
  )('rejects invalid response %j without retrying the legacy reader', async (payload, reason) => {
    const network = mockStream(chunks(payload));
    const fallback = vi.fn(() => chunks(Uint8Array.of(0, 1, 2)));
    await expect(collect(readArtifactStream(network, 'peer', { ...request, fallback }))).rejects.toThrow(reason);
    expect(network.stream.abort).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
  });

  it('does not open a stream for invalid ranges, paths or pre-cancelled calls', async () => {
    const network = mockStream(chunks());
    for (const invalid of [{ offset: -1 }, { offset: 4 }, { offset: 1.5 }, { byteLength: Infinity }, { artifactId: '../x' }, { sessionId: '' }]) {
      await expect(collect(readArtifactStream(network, 'peer', { ...request, ...invalid }))).rejects.toThrow('invalid_artifact_stream_request');
    }
    const signal = AbortSignal.abort(new Error('cancel'));
    await expect(collect(readArtifactStream(network, 'peer', { ...request, signal }))).rejects.toThrow('cancel');
    expect(network.openStream).not.toHaveBeenCalled();
  });

  it('cancels even if an outstanding read never settles', async () => {
    const next = vi.fn(() => new Promise<IteratorResult<Uint8Array>>(() => {}));
    const network = mockStream({ [Symbol.asyncIterator]: () => ({ next }) });
    const controller = new AbortController();
    const pending = expect(collect(readArtifactStream(network, 'peer', { ...request, signal: controller.signal }))).rejects.toThrow('cancel');
    await vi.waitFor(() => {
      expect(next).toHaveBeenCalledOnce();
    });
    controller.abort(new Error('cancel'));
    await pending;
    expect(network.stream.abort).toHaveBeenCalledOnce();
  });
});

describe('paired artifact provider', () => {
  it('rejects spoofed identity fields, extra frames and invalid ranges before lookup', async () => {
    const lookup = vi.fn(() => undefined);
    const handler = createArtifactStreamHandler(lookup);
    for (const frames of [[{ ...request, remotePeerId: 'owner' }], [request, request], [{ ...request, offset: 4 }], [{ ...request, sessionId: 'a'.repeat(3000) }]]) {
      const { stream, sent } = mockStream(encodeJsonFrames(frames));
      await handler({ remotePeerId: 'authenticated', stream });
      expect(stream.abort).toHaveBeenCalledOnce();
      expect(sent).toHaveLength(0);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('never reads a denied, stale or size-mismatched entry', async () => {
    const read = vi.fn();
    const source = (async function*() {
      read();
      yield Uint8Array.of(1);
    })();
    for (const result of [undefined, { byteLength: 1, source }]) {
      const { stream, sent } = mockStream(encodeJsonFrames([request]));
      await createArtifactStreamHandler(() => result)({ remotePeerId: 'peer', stream });
      expect(stream.abort).toHaveBeenCalledOnce();
      expect(sent).toHaveLength(0);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('interrupts pending authorization and ignores a late successful lookup', async () => {
    let approve!: () => void;
    let signal!: AbortSignal;
    const { stream, sent } = mockStream(encodeJsonFrames([request]));
    const handler = createArtifactStreamHandler(access => {
      signal = access.signal;
      return new Promise(resolve => {
        approve = () => {
          resolve({ byteLength: request.byteLength, source: chunks(Uint8Array.of(0, 1, 2)) });
        };
      });
    });
    const pending = handler({ remotePeerId: 'peer', stream });
    await vi.waitFor(() => {
      expect(approve).toBeDefined();
    });
    handler.revoke('peer', request.sessionId);
    await pending;
    approve();
    expect(signal.aborted).toBe(true);
    expect(stream.abort).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(0);
  });

  it('only pulls as the sink drains, splitting large host reads into bounded binary chunks', async () => {
    const size = ARTIFACT_STREAM_CHUNK_BYTES;
    let pulls = 0;
    const source = (async function*() {
      pulls++;
      yield new Uint8Array(size + 1);
      pulls++;
      yield Uint8Array.of(255);
    })();
    const byteLength = size + 2;
    const { stream } = mockStream(encodeJsonFrames([{ ...request, byteLength }]));
    const lengths: number[] = [];
    const counts: number[] = [];
    stream.sink = async input => {
      for await (const chunk of input) {
        lengths.push(chunk.length);
        counts.push(pulls);
      }
    };
    await createArtifactStreamHandler(() => ({ byteLength, source }))({ remotePeerId: 'peer', stream });
    expect(lengths).toEqual([1, size, 1, 1]);
    expect(counts).toEqual([0, 1, 1, 2]);
  });
});
