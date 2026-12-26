import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchChat } from '../index.js';

const host = vi.hoisted(() => ({
  create: vi.fn(),
  restore: vi.fn(),
  stop: vi.fn(),
  render: vi.fn(),
  runner: vi.fn(),
}));

vi.mock('../../runtime/nodeRuntime.js', () => ({ createNodeRuntime: host.create }));
vi.mock('../types.js', () => ({ createCliAgentRunner: host.runner }));
vi.mock('ink', async importOriginal => ({ ...await importOriginal<typeof import('ink')>(), render: host.render }));

const options = { dataDir: tmpdir(), config: {}, localNodeId: 'local-chat' };
const print = { ...options, print: true, prompt: 'hello' };

describe('standalone chat lifecycle', () => {
  beforeEach(() => {
    host.create.mockResolvedValue({ stop: host.stop, backgroundTasks: { restore: host.restore } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('drains print output before closing the one-shot runtime, without restoring tasks', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    host.runner.mockResolvedValue(async function*() {
      yield { type: 'message', data: { content: 'answer' } };
      expect(host.stop).not.toHaveBeenCalled();
    });
    await launchChat(print);
    expect(host.create).toHaveBeenCalledWith(expect.objectContaining({ allowBackgroundTasks: false }));
    expect(output).toHaveBeenCalledWith('answer');
    expect(output).toHaveBeenLastCalledWith('\n');
    expect(host.restore).not.toHaveBeenCalled();
    expect(host.render).not.toHaveBeenCalled();
    expect(host.stop).toHaveBeenCalledOnce();
  });

  it('closes print even if creating the agent runner fails', async () => {
    host.runner.mockRejectedValue(new Error('runner failed'));
    await expect(launchChat(print)).rejects.toThrow('runner failed');
    expect(host.stop).toHaveBeenCalledOnce();
  });

  it('reports a missing print runner without exiting before cleanup', async () => {
    const previous = process.exitCode;
    const error = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      host.runner.mockResolvedValue(undefined);
      await launchChat(print);
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('runner not configured'));
      expect(host.stop).toHaveBeenCalledOnce();
    } finally {
      process.exitCode = previous;
    }
  });

  it.each(['/exit', '/quit'])('restores before showing Ink and drains it on %s', async command => {
    const events: string[] = [];
    host.restore.mockImplementation(async () => {
      events.push('restore');
    });
    host.stop.mockImplementation(async () => {
      events.push('stop');
    });
    host.render.mockImplementation(({ props }: { props: { onSubmit: (text: string) => Promise<void> } }) => {
      events.push('render');
      return {
        unmount: () => events.push('unmount'),
        waitUntilExit: () => props.onSubmit(command),
      };
    });
    await launchChat(options);
    expect(host.create).toHaveBeenCalledWith(expect.objectContaining({ allowBackgroundTasks: true, localNodeId: 'local-chat' }));
    expect(events).toEqual(['restore', 'render', 'unmount', 'stop']);
  });

  it('closes on normal Ink exit and removes signal listeners without requiring a background service', async () => {
    host.create.mockResolvedValue({ stop: host.stop });
    const unmount = vi.fn();
    host.render.mockReturnValue({
      unmount,
      waitUntilExit: async () => {
        expect(process.listeners('SIGTERM')).toContain(unmount);
        expect(process.listeners('SIGINT')).toContain(unmount);
      },
    });
    await launchChat(options);
    expect(process.listeners('SIGTERM')).not.toContain(unmount);
    expect(process.listeners('SIGINT')).not.toContain(unmount);
    expect(host.stop).toHaveBeenCalledOnce();
  });

  it('stops the interactive runtime if task recovery fails', async () => {
    host.restore.mockRejectedValue(new Error('restore failed'));
    await expect(launchChat(options)).rejects.toThrow('restore failed');
    expect(host.render).not.toHaveBeenCalled();
    expect(host.stop).toHaveBeenCalledOnce();
  });
});
