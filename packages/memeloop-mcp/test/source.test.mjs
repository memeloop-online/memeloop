import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createMcpToolSource, McpToolError } from '@memeloop/mcp';
import { connectStdio } from '@memeloop/mcp/node';

const inputSchema = { type: 'object', properties: { x: { enum: [1, 2] } }, required: ['x'] };
const tool = { name: 'remote', inputSchema };

test('borrowed client: paging, host alias, signal, schema and ownership', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  let closed = false;
  const source = createMcpToolSource({ client: {
    async listTools({ cursor }, options) {
      assert.equal(options.signal, signal);
      return cursor === undefined ? { tools: [{ ...tool, name: 'skip' }], nextCursor: '' }
        : (assert.equal(cursor, ''), { tools: [tool] });
    },
    async callTool(params, schema, options) {
      assert.equal(options.signal, signal);
      assert.deepEqual(params, { name: 'remote', arguments: { x: 1 } });
      controller.abort();
      return { content: [] };
    },
    close() { closed = true; },
  } });
  const all = await source.listTools({ signal });
  assert.equal(all.length, 2);
  const [alias] = all.filter(t => t.name === 'remote').map(t => ({ ...t, name: 'local' }));
  assert.equal(alias.parameters, inputSchema);
  assert.equal(alias.effect, 'unknown');
  await assert.rejects(alias.execute({ x: 1 }, { signal }), { name: 'AbortError' });
  await assert.rejects(source.listTools({ signal }), { name: 'AbortError' });
  await source.dispose();
  assert.equal(closed, false);
});

test('reject duplicate names and non-adjacent cursor cycles', async () => {
  for (const duplicate of [true, false]) {
    const cursors = ['a', 'b', 'a'];
    const source = createMcpToolSource({ client: {
      async listTools() { return { tools: duplicate ? [tool] : [], nextCursor: cursors.shift() }; },
    } });
    await assert.rejects(source.listTools(), duplicate ? /Duplicate/ : /cycle/);
  }
});

test('SDK stdio, structured success, failure and disposal', async () => {
  const source = await connectStdio({ command: process.execPath, args: ['fixture.mjs', '--serve'],
    cwd: fileURLToPath(new URL('.', import.meta.url)) });
  try {
    const [echo] = await source.listTools();
    const { result } = await echo.execute({ message: 'hello' });
    assert.deepEqual(result.structuredContent, { message: 'hello' });
    assert.equal(result.content[0].text, 'hello');
    await assert.rejects(echo.execute({ message: 'oops', fail: true }), error =>
      error instanceof McpToolError && error.message === 'oops' && error.result.structuredContent.fail);
  } finally {
    const closing = source.dispose();
    assert.equal(source.dispose(), closing);
    await closing;
  }
  await assert.rejects(source.listTools());
});

// Reply to initialize with a protocol error, then stay alive until stdin closes.
const brokenServer = `
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.once('line', line => {
    const { method, id } = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({
      jsonrpc: '2.0', id, error: { code: -32603, message: 'synthetic handshake failure' }
    }));
  });
  setTimeout(() => process.exit(91), 15000).unref();
`;

test('failed stdio handshake rejects and shuts down the child', { timeout: 10000 }, async t => {
  const children = channel('child_process');
  let child, exited;
  function observe({ process: proc }) {
    proc.once('spawn', () => {
      if (!proc.spawnargs.includes(brokenServer)) return;
      child = proc;
      exited = once(child, 'exit');
    });
  }
  children.subscribe(observe);
  t.after(() => {
    children.unsubscribe(observe);
    if (child?.exitCode === null && child.signalCode === null) child.kill();
  });
  await assert.rejects(connectStdio({ command: process.execPath, args: ['-e', brokenServer] }),
    /synthetic handshake failure/);
  assert.ok(child, 'observed fixture spawn');
  const [code] = await exited;
  assert.notEqual(code, 91, 'fixture watchdog fired');
});

test('stdio cancellation reaches a running server handler', { timeout: 10000 }, async t => {
  const source = await connectStdio({ command: process.execPath, args: ['fixture.mjs', '--serve'],
    cwd: fileURLToPath(new URL('.', import.meta.url)) });
  t.after(() => source.dispose());
  const [echo] = await source.listTools();
  const controller = new AbortController();
  const pending = echo.execute({ message: 'wait' }, { signal: controller.signal });
  pending.catch(() => {}); // Observe early rejection even if synchronization fails.
  await echo.execute({ message: 'started' });
  controller.abort();
  await assert.rejects(pending, /AbortError/);
  await echo.execute({ message: 'cancelled' });
});
