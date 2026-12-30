// Opt-in integration test. Only synthetic text; never use the caller's home or keys.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve, isAbsolute, dirname, delimiter } from 'node:path';
import { codexAgent, connectAgent } from '@memeloop/acp/client';

const root = process.argv[2];
if (!root || !isAbsolute(root)) throw new Error('Provide an absolute temporary directory');
const adapter = codexAgent();
if (!adapter.args) throw new Error('Install @agentclientprotocol/codex-acp as an optional peer');
const home = await mkdtemp(join(resolve(root), 'acp-smoke-'));
const cwd = join(home, 'fixture');
let requests = 0;
let abortTurn;
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end();
  for await (const _ of req) { /* drain */ }
  const n = ++requests;
  console.log('localhost responses', n);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const send = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  const id = 'resp_' + n;
  const item = { id: 'msg_' + n, type: 'message', role: 'assistant', content: [] };
  send('response.created', { response: { id, status: 'in_progress' } });
  send('response.output_item.added', { output_index: 0, item });
  for (const delta of ['loop', 'back']) {
    send('response.output_text.delta', { output_index: 0, content_index: 0, item_id: item.id, delta });
    if (abortTurn) return; // Keep the stream open until Codex interrupts this turn.
    await new Promise(done => setTimeout(done, 80));
  }
  send('response.output_item.done', { output_index: 0, item: { ...item, status: 'completed', content: [{ type: 'output_text', text: 'loopback' }] } });
  send('response.completed', { response: { id, status: 'completed', usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } });
  res.end();
});
try {
  await mkdir(cwd);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  await writeFile(join(home, 'config.toml'), [
    'model = "gpt-5.4"', 'model_provider = "fixture"', 'sandbox_mode = "read-only"',
    'approval_policy = "never"', 'cli_auth_credentials_store = "file"',
    '[features]', 'plugins = false', '[analytics]', 'enabled = false', '[model_providers.fixture]', 'name = "Fixture"',
    'base_url = "' + url + '"', 'wire_api = "responses"', 'experimental_bearer_token = "dummy-local"',
    'request_max_retries = 0', 'stream_max_retries = 0',
  ].join('\n'));
  const env = {
    HOME: home, USERPROFILE: home, CODEX_HOME: home, TEMP: home, TMP: home, TMPDIR: home,
    APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    SystemRoot: process.env.SystemRoot,
    // Exclude git and credential helpers: Codex may otherwise refresh its plugin catalog.
    PATH: [dirname(process.execPath), ...(process.platform === 'win32' ? [join(process.env.SystemRoot, 'System32')] : [])].join(delimiter),
  };
  const chunks = [];
  let diagnostics = '';
  const open = () => connectAgent({ ...adapter, cwd, env, startupTimeoutMs: 12000,
    onStderr: text => { diagnostics += text; process.stderr.write(text); },
    onUpdate({ update }) {
      if (update.sessionUpdate === 'agent_message_chunk') {
        chunks.push(update.content.text);
        if (update.content.text === 'loop') abortTurn?.abort();
      }
    },
  });
  let agent = await open();
  try {
    console.log('initialize', agent.info.protocolVersion, agent.info.agentInfo?.version);
    const id = await agent.start();
    console.log('session/new ok');
    const result = await agent.prompt(id, 'Reply loopback', AbortSignal.timeout(15000));
    console.log(result.stopReason, chunks.slice(-2));
    assert.equal(result.stopReason, 'end_turn');
    assert.deepEqual(chunks.slice(-2), ['loop', 'back']);
    assert.ok(requests > 0);
    await agent.close();
    console.log('closed');
    agent = await open();
    assert.equal(await agent.resume(id), id);
    console.log('resume ok');
    abortTurn = new AbortController();
    const cancelled = await agent.prompt(id, 'abort-fixture', AbortSignal.any([abortTurn.signal, AbortSignal.timeout(12000)]));
    assert.ok(abortTurn.signal.aborted);
    assert.equal(cancelled.stopReason, 'cancelled');
    abortTurn = undefined;
    console.log('cancel ok');
  } finally { await agent.close(); }
  if (process.argv[3]) {
    const cli = resolve(process.argv[3]);
    // Deterministically exercise a final chunk flushed only when the CLI closes stdin.
    const lateAgent = join(home, 'late.mjs');
    await writeFile(lateAgent, `
      import { createInterface } from 'node:readline';
      const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {} } });
        if (method === 'session/new') send({ id, result: { sessionId: 'late' } });
        if (method === 'session/prompt') send({ id, result: { stopReason: 'end_turn' } });
      }
      send({ method: 'session/update', params: { sessionId: 'late', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tail' },
      } } });
    `);
    const late = await promisify(execFile)(process.execPath, [cli, 'acp', 'run', '--agent', process.execPath,
      '--arg', lateAgent, '--json', '--prompt', 'flush'], { cwd, env, timeout: 10000 });
    const flushed = late.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(flushed.map(e => e.update?.content.text ?? e.stopReason ?? e.sessionId), ['late', 'tail', 'end_turn']);
    console.log('CLI EOF drain ok');
    const run = async extra => {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, 'acp', 'run', '--agent', 'codex',
        '--json', '--prompt', 'Reply loopback', ...extra], { cwd, env, timeout: 25000 });
      diagnostics += stderr;
      const events = stdout.trim().split('\n').map(line => JSON.parse(line));
      const text = events.filter(e => e.update?.sessionUpdate === 'agent_message_chunk').map(e => e.update.content.text);
      assert.deepEqual(text.slice(-2), ['loop', 'back']);
      assert.equal(events.filter(e => 'stopReason' in e).length, 1);
      assert.equal(events.at(-1).stopReason, 'end_turn');
      const session = events.find(e => e.sessionId && !e.update)?.sessionId;
      assert.ok(session);
      console.log('CLI', extra.length ? 'resume' : 'new', text.slice(-2), 'end_turn');
      return session;
    };
    const session = await run([]);
    assert.equal(await run(['--resume', session]), session);
  }
  assert.doesNotMatch(diagnostics, /EPIPE|EBUSY/);
} finally {
  server.close();
  server.closeAllConnections();
  await rm(home, { recursive: true, force: true, maxRetries: 10 });
}
