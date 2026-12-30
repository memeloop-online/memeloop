import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { connectAgent, createAcpDelegate } from '@memeloop/acp/client';

const child = {
  command: process.execPath,
  args: [fileURLToPath(new URL('./fixture.mjs', import.meta.url))],
  env: {},
  startupTimeoutMs: 4000,
};

for (const [decision, expected] of [[undefined, 'no'], ['yes', 'yes'], ['bad', 'no']]) {
  test('stdio: resume, stream, permission ' + decision, { timeout: 10000 }, async t => {
    const updates = [];
    const agent = await connectAgent({
      ...child, permission: decision ? () => decision : undefined,
      onUpdate: event => updates.push(event.update),
    });
    t.after(() => agent.close());
    const id = await agent.start();
    assert.equal(await agent.resume(id), 'fixture');
    await assert.rejects(agent.resume('missing'));
    assert.equal((await agent.prompt(id, 'hello')).stopReason, 'end_turn');
    assert.deepEqual(updates.map(u => u.sessionUpdate), [
      'tool_call', 'tool_call_update', 'agent_message_chunk', 'usage_update',
    ]);
    assert.equal(updates[2].content.text, 'hello:' + expected);
    assert.equal(updates[3].used, 3);
  });
}

test('session/cancel stops a running turn without losing the session', { timeout: 10000 }, async t => {
  const controller = new AbortController();
  const agent = await connectAgent({ ...child, onUpdate: () => controller.abort() });
  t.after(() => agent.close());
  const id = await agent.start();
  assert.equal((await agent.prompt(id, 'wait', controller.signal)).stopReason, 'cancelled');
  assert.equal((await agent.prompt(id, 'again')).stopReason, 'end_turn');
});

test('exiting, silent and missing adapters reject instead of hanging', { timeout: 10000 }, async () => {
  await assert.rejects(connectAgent({ ...child, args: ['-e', 'process.exit(7)'] }));
  await assert.rejects(connectAgent({ ...child, args: ['-e', 'process.stdin.resume()'], startupTimeoutMs: 150 }));
  await assert.rejects(connectAgent({ ...child, command: 'missing-memeloop-fixture-executable' }));
});


test('failed permission callback denies; already aborted prompt sends nothing', { timeout: 10000 }, async t => {
  const chunks = [];
  const agent = await connectAgent({ ...child,
    permission() { throw new Error('unavailable'); },
    onUpdate({ update }) { if (update.content?.text) chunks.push(update.content.text); },
  });
  t.after(() => agent.close());
  const id = await agent.start();
  await assert.rejects(agent.prompt(id, 'ignored', AbortSignal.abort()), { name: 'AbortError' });
  await agent.prompt(id, 'decision');
  assert.deepEqual(chunks, ['decision:no']);
});

test('close interrupts an active turn and is idempotent', { timeout: 10000 }, async () => {
  const started = Promise.withResolvers();
  const agent = await connectAgent({ ...child, onUpdate: () => started.resolve() });
  try {
    const id = await agent.start();
    const pending = assert.rejects(agent.prompt(id, 'wait'));
    await started.promise;
    await assert.rejects(agent.prompt(id, 'duplicate'), /already prompting/);
    await Promise.all([agent.close(), agent.close(), agent.closed, pending]);
  } finally { await agent.close(); }
});

test('default child environment excludes app secrets', { timeout: 10000 }, async () => {
  process.env.MEMELOOP_ACP_TEST_SENTINEL = 'not-a-secret';
  try {
    const agent = await connectAgent({ ...child, env: undefined, args: ['--input-type=module', '-e',
      'if (process.env.MEMELOOP_ACP_TEST_SENTINEL) process.exit(8); await import(' +
      JSON.stringify(new URL('./fixture.mjs', import.meta.url).href) + ')'] });
    await agent.close();
  } finally { delete process.env.MEMELOOP_ACP_TEST_SENTINEL; }
});

test('bound delegate passes model input as text and resumes across children', { timeout: 10000 }, async () => {
  const chunks = [];
  const delegate = createAcpDelegate({ ...child,
    onUpdate({ update }) { if (update.content?.text) chunks.push(update.content.text); },
  });
  const first = await delegate('--agent something & echo');
  const next = await delegate('next', undefined, first.sessionId);
  assert.equal(next.stopReason, 'end_turn');
  assert.deepEqual(chunks, ['--agent something & echo:no', 'next:no']);
});

test('stdio: a host exception after an update rejects the prompt, not end_turn', { timeout: 10000 }, async t => {
  const updates = [];
  const agent = await connectAgent({ ...child, onUpdate: event => updates.push(event.update) });
  t.after(() => agent.close());
  const id = await agent.start();
  await assert.rejects(agent.prompt(id, 'fail'));
  assert.equal(updates[0].sessionUpdate, 'tool_call');
  assert.equal((await agent.prompt(id, 'retry')).stopReason, 'end_turn');
});
