import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { createMemeLoopRuntime, type MemeLoopRunStatus, type MemeLoopRuntimeUpdate } from '../../runtime.js';
import { SESSION_BRIDGE_LIMITS as limits, type SessionBridgeUpdate } from '../sessionBridge.js';
import { createSessionBridgeClient } from '../sessionBridgeClient.js';
import { createSessionBridgeHandler, type SessionBridgeHandlerOptions } from '../sessionBridgeHandler.js';

const endpoint = 'https://wiki.test/embedded/session';
const session = { conversationId: 'wiki', requestPeerId: 'owner', definitionId: 'wiki-agent' };
const input = { requestId: 'request-1', message: 'Hello' };
const ref = { requestId: input.requestId, runId: 'run:12345678' };
const coldReplay = [{ type: 'notice', reason: 'replay-unavailable' }, { type: 'status', state: 'completed' }];

function connect(handler: (request: Request) => Promise<Response>) {
  return createSessionBridgeClient({ endpoint, fetch: (url, init) => handler(new Request(url, init)) });
}

async function collect(stream: AsyncIterable<SessionBridgeUpdate>) {
  const events: SessionBridgeUpdate[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function fixture() {
  const run: MemeLoopRunStatus = {
    ...session,
    runId: ref.runId,
    requestId: `session-bridge:${ref.requestId}`,
    turnId: 'private-turn',
    payloadDigest: 'private-digest',
    state: 'running',
    acceptedAt: 1,
    updatedAt: 1,
  };
  const listeners = new Set<(update: MemeLoopRuntimeUpdate) => void>();
  function emit(update: MemeLoopRuntimeUpdate) {
    for (const listener of listeners) listener(update);
  }
  function message(data: unknown, runId = run.runId) {
    emit({ conversationId: session.conversationId, runId, type: 'agent-step', step: { type: 'message', data } });
  }
  function finish() {
    run.state = 'completed';
    emit({ type: 'agent-done', conversationId: session.conversationId, runId: run.runId });
  }
  const handle = { ...run, state: 'accepted' as const };
  const runtime = {
    sendMessage: vi.fn(async () => handle),
    getRunStatus: vi.fn(async () => run),
    cancelRun: vi.fn(async () => false),
    subscribeToUpdates: vi.fn((_id: string, listen: (event: MemeLoopRuntimeUpdate) => void) => {
      listeners.add(listen);
      return () => listeners.delete(listen);
    }),
  } satisfies SessionBridgeHandlerOptions['runtime'];
  const authorize = vi.fn<SessionBridgeHandlerOptions['authorize']>(() => session);
  const handler = createSessionBridgeHandler({ runtime, authorize });
  return { runtime, authorize, handler, client: connect(handler), emit, message, finish, listeners, run, handle };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('embedded session bridge', () => {
  it('uses the real runtime ledger, replays a fast reply, and recovers status after handler replacement', async () => {
    const executed = vi.fn();
    const runtime = createMemeLoopRuntime({
      storage: createTestStorage({ events: [] }),
      localNodeId: 'host',
      llmProvider: { name: 'test', chat: vi.fn() },
      tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [] },
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      async *runAgentToolLoop() {
        executed();
        yield { type: 'thinking', data: 'hidden' };
        yield { type: 'message', data: 'Hello 世界' };
      },
    }, { allowEphemeralRunState: true });
    try {
      const createClient = () => connect(createSessionBridgeHandler({ runtime, authorize: () => session }));
      const client = createClient();
      const result = await client.send(input);
      await vi.waitFor(async () => {
        expect((await client.status(result)).state).toBe('completed');
      });
      const completed = { ...result, state: 'completed' };
      expect(await client.send(input)).toEqual(completed);
      expect(executed).toHaveBeenCalledOnce();
      await expect(client.send({ ...input, message: 'changed' })).rejects.toMatchObject({ status: 409 });
      expect(await collect(client.watch(result))).toEqual([{ type: 'text', text: 'Hello 世界' }, { type: 'status', state: 'completed' }]);
      const restarted = createClient();
      expect(await restarted.status(result)).toEqual(completed);
      expect(await collect(restarted.watch(result))).toEqual(coldReplay);
      await restarted.send(input);
      expect(await collect(restarted.watch(result))).toEqual(coldReplay);
      expect(executed).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it('subscribes before admission and projects only matching public text, including on the raw wire', async () => {
    const { runtime, handle, emit, message, finish, client, handler, listeners } = fixture();
    runtime.sendMessage.mockImplementation(async () => {
      message('private-other-run', 'run:other');
      emit({ type: 'agent-step', conversationId: 'other', runId: ref.runId, step: { type: 'message', data: 'private-other-session' } });
      emit({ type: 'agent-step', conversationId: 'wiki', step: { type: 'message', data: 'private-unscoped' } });
      for (const type of ['thinking', 'tool', 'permission_request'] as const) {
        emit({ type: 'agent-step', conversationId: 'wiki', runId: ref.runId, step: { type, data: 'private-internal' } });
      }
      message({ role: 'tool', content: 'private-tool' });
      message({ role: 'assistant', hidden: true, content: 'private-hidden' });
      message({ type: 'reasoning-delta', text: 'private-reason' });
      message({ type: 'tool-input-delta', delta: 'private-args' });
      message({ type: 'other', content: 'private-unknown' });
      message({ type: 'text-delta', text: 'hi', id: 'private-provider' });
      message({ role: 'assistant', content: '!', metadata: { secret: 'private-secret' } });
      finish();
      return handle;
    });
    expect(await client.send(input)).toEqual({ ...ref, state: 'completed' });
    expect(runtime.sendMessage).toHaveBeenCalledWith({ ...session, requestId: 'session-bridge:request-1', message: 'Hello' });
    const response = await handler(
      new Request(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://wiki.test' },
        body: JSON.stringify({ operation: 'watch', ...ref }),
      }),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await response.text()).trim().split('\n').map(line => JSON.parse(line) as unknown)).toEqual([
      { ...ref, type: 'text', text: 'hi!' },
      { ...ref, type: 'status', state: 'completed' },
    ]);
    expect(listeners.size).toBe(0);
  });

  it('streams live text, detaches without cancelling and replays on reattach within the bounded window', async () => {
    vi.useFakeTimers();
    const { runtime, client, message, listeners, finish } = fixture();
    const run = await client.send(input);
    const stream = client.watch(run)[Symbol.asyncIterator]();
    expect((await stream.next()).value).toEqual({ type: 'status', state: 'running' });
    message('first');
    expect((await stream.next()).value).toEqual({ type: 'text', text: 'first' });
    await stream.return?.();
    expect(runtime.cancelRun).not.toHaveBeenCalled();
    message(' second');
    finish();
    expect(await collect(client.watch(run))).toEqual([{ type: 'text', text: 'first second' }, { type: 'status', state: 'completed' }]);
    expect(listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(limits.reconnectMs + 1);
    expect(await collect(client.watch(run))).toEqual(coldReplay);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers each delta once when a pending read synchronously pulls again during enqueue', async () => {
    const { client, message, finish } = fixture();
    const run = await client.send(input);
    const stream = client.watch(run)[Symbol.asyncIterator]();
    await stream.next();
    for (const text of ['Break', 'fast']) {
      const pending = stream.next();
      await Promise.resolve();
      message({ type: 'text-delta', id: 'answer', text });
      expect((await pending).value).toEqual({ type: 'text', text });
    }
    finish();
    expect((await stream.next()).value).toEqual({ type: 'status', state: 'completed' });
    expect((await stream.next()).done).toBe(true);
  });

  it.each([
    { conversationId: 'other' },
    { requestPeerId: 'other' },
    { requestId: 'request-1' },
    { definitionId: 'other' },
    { runId: 'run:other' },
  ])('denies reads, streams and cancellation on ownership mismatch: %j', async mismatch => {
    const { client, runtime, run } = fixture();
    Object.assign(run, mismatch);
    await expect(client.status(ref)).rejects.toMatchObject({ status: 404 });
    await expect(collect(client.watch(ref))).rejects.toMatchObject({ status: 404 });
    await expect(client.stop(ref)).rejects.toMatchObject({ status: 404 });
    expect(runtime.cancelRun).not.toHaveBeenCalled();
    expect(runtime.subscribeToUpdates).not.toHaveBeenCalled();
  });

  it('uses only a verified runId for stop and reports the outcome of a race with completion', async () => {
    const { run, client, runtime } = fixture();
    runtime.cancelRun.mockImplementation(async () => {
      run.state = 'completed';
      return false;
    });
    expect(await client.stop(ref)).toEqual({ ...ref, state: 'completed' });
    await client.stop(ref);
    expect(runtime.cancelRun).toHaveBeenCalledOnce();
    expect(runtime.cancelRun).toHaveBeenCalledWith(ref.runId);
  });

  it('rejects cross-origin, oversized, unscoped and unauthenticated input before runtime access', async () => {
    const { runtime, handler, authorize } = fixture();
    const send = { operation: 'send', ...input };
    const post = (data: unknown, headers = {}) =>
      handler(
        new Request(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(data),
        }),
      );
    expect((await handler(new Request(endpoint))).status).toBe(405);
    for (const headers of [{ origin: 'https://other.test' }, { origin: 'null' }, { 'sec-fetch-site': 'same-site' }]) {
      const response = await post(send, headers);
      expect(response.status).toBe(403);
      expect(response.headers.has('access-control-allow-origin')).toBe(false);
    }
    expect((await post(send, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await post({ ...send, message: '文'.repeat(limits.requestBytes / 2) })).status).toBe(413);
    for (
      const invalid of [
        { ...send, requestId: ' ' },
        { ...send, message: '' },
        { ...send, requestPeerId: 'local' },
        { ...send, conversationId: 'other' },
        { ...send, definitionId: 'root' },
        { ...send, runtime: 'other' },
        { ...ref, operation: 'stop', runId: '../bad' },
        { operation: 'watch', runId: ref.runId },
      ]
    ) {
      expect((await post(invalid)).status).toBe(400);
    }
    expect(authorize).not.toHaveBeenCalled();
    authorize.mockReturnValueOnce(null).mockReturnValueOnce({ ...session, requestPeerId: '  ' });
    expect((await post(send)).status).toBe(403);
    expect((await post(send)).status).toBe(403);
    expect(runtime.sendMessage).not.toHaveBeenCalled();
    expect(runtime.getRunStatus).not.toHaveBeenCalled();
    expect(runtime.subscribeToUpdates).not.toHaveBeenCalled();
  });

  it('releases failed admissions and never relays host or upstream error bodies', async () => {
    const { runtime, handler, listeners } = fixture();
    runtime.sendMessage.mockRejectedValue(new Error('secret exception'));
    const response = await handler(
      new Request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'send', ...input }),
      }),
    );
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('secret');
    expect(listeners.size).toBe(0);
    const client = createSessionBridgeClient({ endpoint, fetch: async () => new Response('secret upstream payload', { status: 503 }) });
    await expect(client.send(input)).rejects.toMatchObject({ message: 'Session bridge request failed', status: 503 });
  });

  it.each([['<tool_', 'use name="secret">secret'], ['Bea', 'rer secret'], ['s', 'k-secretKEY12345']])('blocks split private markers %s', async (first, second) => {
    const { client, message, finish } = fixture();
    await client.send(input);
    message({ type: 'text-delta', text: first });
    message({ type: 'text-delta', text: second });
    message('secret continuation');
    finish();
    const events = await collect(client.watch(ref));
    expect(JSON.stringify(events)).not.toContain('secret');
    expect(events.slice(-2)).toEqual([{ type: 'notice', reason: 'blocked' }, { type: 'status', state: 'completed' }]);
  });

  it('allows a standalone token label without treating the run as blocked', async () => {
    const { client, message, finish } = fixture();
    await client.send(input);
    message('The field is named token:');
    finish();
    expect(await collect(client.watch(ref))).toEqual([{ type: 'text', text: 'The field is named token:' }, { type: 'status', state: 'completed' }]);
  });

  it('fails closed before long padding can displace a split credential name', async () => {
    const { client, message, finish } = fixture();
    await client.send(input);
    message('api_key');
    message(' '.repeat(128));
    message('= private-value');
    finish();
    expect(await collect(client.watch(ref))).toEqual([
      { type: 'text', text: 'api_key' },
      { type: 'notice', reason: 'blocked' },
      { type: 'status', state: 'completed' },
    ]);
  });

  it.each(['', ' '.repeat(128)])('reports blocked output once, before terminal status, even across a split assignment (%#)', async padding => {
    const { client, message, finish } = fixture();
    await client.send(input);
    const stream = client.watch(ref)[Symbol.asyncIterator]();
    expect((await stream.next()).value).toEqual({ type: 'status', state: 'running' });
    message('token:');
    expect((await stream.next()).value).toEqual({ type: 'text', text: 'token:' });
    message(padding);
    message('sensitive-value');
    message('hidden continuation');
    expect((await stream.next()).value).toEqual({ type: 'notice', reason: 'blocked' });
    finish();
    expect((await stream.next()).value).toEqual({ type: 'status', state: 'completed' });
    expect((await stream.next()).done).toBe(true);
    expect(await collect(client.watch(ref))).toEqual([
      { type: 'text', text: 'token:' },
      { type: 'notice', reason: 'blocked' },
      { type: 'status', state: 'completed' },
    ]);
  });

  it('sends an explicit truncation after the last complete safe delta, both live and on replay', async () => {
    const { client, message, finish } = fixture();
    await client.send(input);
    const stream = client.watch(ref)[Symbol.asyncIterator]();
    await stream.next();
    const text = '文'.repeat(limits.textCodeUnits);
    message(text);
    expect((await stream.next()).value).toEqual({ type: 'text', text });
    message('x');
    message('extra');
    expect((await stream.next()).value).toEqual({ type: 'notice', reason: 'truncated' });
    finish();
    expect((await stream.next()).value).toEqual({ type: 'status', state: 'completed' });
    expect((await stream.next()).done).toBe(true);
    expect(await collect(client.watch(ref))).toEqual([
      { type: 'text', text },
      { type: 'notice', reason: 'truncated' },
      { type: 'status', state: 'completed' },
    ]);
  });

  it('reports an unavailable replay while continuing to watch durable state', async () => {
    vi.useFakeTimers();
    const { client, run } = fixture();
    const stream = client.watch(ref)[Symbol.asyncIterator]();
    expect((await stream.next()).value).toEqual({ type: 'status', state: 'running' });
    expect((await stream.next()).value).toEqual({ type: 'notice', reason: 'replay-unavailable' });
    run.state = 'failed';
    await vi.advanceTimersByTimeAsync(1000);
    expect((await stream.next()).value).toEqual({ type: 'status', state: 'failed' });
    expect((await stream.next()).done).toBe(true);
  });

  it('does not start a fresh transcript in the middle of an older run on a cold send retry', async () => {
    const { client, runtime, message, finish, run, handle, listeners } = fixture();
    run.startedAt = Date.now() - 1000;
    runtime.sendMessage.mockImplementation(async () => {
      message('private continuation');
      return handle;
    });
    await client.send(input);
    expect(listeners.size).toBe(0);
    finish();
    expect(await collect(client.watch(ref))).toEqual(coldReplay);
  });

  it('aborts a watch without stopping execution; a missed completion is reconciled from durable state', async () => {
    vi.useFakeTimers();
    const { client, runtime, run, listeners } = fixture();
    const accepted = await client.send(input);
    const controller = new AbortController();
    const iterator = client.watch(accepted, { signal: controller.signal })[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ type: 'status', state: 'running' });
    controller.abort();
    await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError' });
    expect(runtime.cancelRun).not.toHaveBeenCalled();
    const reconnected = client.watch(accepted)[Symbol.asyncIterator]();
    await reconnected.next();
    run.state = 'cancelled';
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await reconnected.next()).value).toEqual({ type: 'status', state: 'cancelled' });
    await reconnected.next();
    await vi.advanceTimersByTimeAsync(limits.reconnectMs + 1);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects truncated or mismatched NDJSON without presenting an exception as text', async () => {
    for (
      const line of [
        '{"private":',
        JSON.stringify({ ...ref, type: 'text', text: 'secret', runId: 'other' }),
        JSON.stringify({ ...ref, type: 'notice', reason: 'secret exception' }),
        JSON.stringify({ ...ref, type: 'status', state: 'running' }),
      ]
    ) {
      const client = createSessionBridgeClient({
        endpoint,
        fetch: async () => new Response(`${line}\n`, { headers: { 'Content-Type': 'application/x-ndjson' } }),
      });
      await expect(collect(client.watch(ref))).rejects.toMatchObject({ status: 0, message: 'Session bridge request failed' });
    }
  });
});
