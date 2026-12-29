import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatOptions } from '../chat/types.js';

const host = vi.hoisted(() => ({
  config: vi.fn(),
  launch: vi.fn(),
  run: vi.fn(),
  stop: vi.fn(),
}));

vi.mock('../config.js', async importOriginal => ({
  ...await importOriginal<typeof import('../config.js')>(),
  loadConfig: host.config,
}));
vi.mock('../chat/index.js', async importOriginal => {
  const { launchChat } = await importOriginal<typeof import('../chat/index.js')>();
  return {
    async launchChat(options?: ChatOptions) {
      host.launch(options);
      if (options?.print) await launchChat({ ...options, dataDir: tmpdir(), localNodeId: 'cli-test' });
    },
  };
});
vi.mock('../runtime/nodeRuntime.js', () => ({ createNodeRuntime: async () => ({ stop: host.stop }) }));
vi.mock('../chat/types.js', () => ({ createCliAgentRunner: async () => host.run }));
// Interactive launches are stubbed above; one-shot chat must not even import Ink.
vi.mock('ink', () => {
  throw new Error('chat --print loaded the interactive renderer');
});

const previousExitCode = process.exitCode;
const originalArguments = process.argv;

async function cli(...args: string[]) {
  process.argv = [process.execPath, 'memeloop', ...args];
  await import('../cli.js');
}

beforeEach(() => {
  vi.resetModules();
  process.exitCode = undefined;
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.spyOn(process, 'exit').mockImplementation(code => {
    throw new Error(`exit:${code}`);
  });
  host.config.mockReturnValue({ providers: [{ providerId: 'fixture' }] });
  host.run.mockImplementation(async function*() {
    yield { type: 'message', data: 'reply' };
  });
});

afterEach(() => {
  process.argv = originalArguments;
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each([[], ['chat']])('keeps the interactive entry with no print flags %#', async (...args) => {
  await cli(...args);
  expect(host.launch).toHaveBeenCalledWith(undefined);
  expect(process.exitCode).toBeUndefined();
});

it('passes the prompt verbatim to one-shot chat and drains the reply', async () => {
  await cli('chat', '--print', '--prompt', 'hello world');
  expect(host.run).toHaveBeenCalledWith(expect.objectContaining({ message: 'hello world' }));
  expect(process.stdout.write).toHaveBeenCalledWith('reply');
  expect(host.stop).toHaveBeenCalledOnce();
  expect(process.exitCode).toBeUndefined();
});

it('prints only visible reply deltas after a Wiki script, preserving whitespace and order', async () => {
  host.run.mockImplementation(async function*() {
    yield { type: 'message', data: { type: 'reasoning-delta', text: 'private' } };
    yield { type: 'message', data: { type: 'tool-input-delta', text: 'script' } };
    yield { type: 'tool', data: { toolId: 'run-tool-script', result: 'internal result' } };
    yield { type: 'message', data: { hidden: true, content: 'hidden' } };
    yield { type: 'message', data: { role: 'tool', content: 'receipt' } };
    yield { type: 'message', data: { type: 'text-start', id: 'reply' } };
    yield { type: 'message', data: { type: 'text-delta', id: 'reply', text: '已添加' } };
    yield { type: 'message', data: { type: 'text-delta', id: 'reply', text: ' Breakfast' } };
    yield { type: 'message', data: { type: 'text-end', id: 'reply' } };
    yield { type: 'message', data: { type: 'finish', content: 'duplicate' } };
  });
  await cli('chat', '--print', '--prompt', 'schedule breakfast');
  expect(vi.mocked(process.stdout.write).mock.calls.map(([text]) => text)).toEqual(['已添加', ' Breakfast', '\n']);
  expect(host.stop).toHaveBeenCalledOnce();
});

it.each(['from stdin\n', '   \n'])('reads piped input when --prompt is omitted: %j', async input => {
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([input]) as typeof process.stdin);
  await cli('chat', '--print');
  if (input.trim()) {
    expect(host.run).toHaveBeenCalledWith(expect.objectContaining({ message: 'from stdin' }));
    expect(process.exitCode).toBeUndefined();
  } else {
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('requires --prompt or piped stdin'));
    expect(host.run).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  }
});

it('reports missing providers without starting a conversation or returning success', async () => {
  host.config.mockReturnValue({ providers: [] });
  await cli('chat', '--print', '--prompt', 'hello');
  expect(process.stderr.write).toHaveBeenCalledWith(expect.stringMatching(/No LLM provider configured.*memeloop config/));
  expect(host.launch).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it('rejects --prompt without --print instead of opening the TUI', async () => {
  await cli('chat', '--prompt', 'hello');
  expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('--prompt requires chat --print'));
  expect(host.launch).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it('keeps --print out of the top-level option set', async () => {
  await expect(cli('--print')).rejects.toThrow('exit:1');
  expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining("unknown option '--print'"));
  expect(host.launch).not.toHaveBeenCalled();
});
