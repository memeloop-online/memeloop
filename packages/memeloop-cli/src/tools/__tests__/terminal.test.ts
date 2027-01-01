import { BackgroundTaskService, canonicalizeToolResult, MemoryBackgroundTaskStore, type ToolInvocationContext } from 'memeloop';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ToolRegistry } from '../../runtime/toolRegistry.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import {
  createTerminalReceiptReader,
  createTerminalRestartWork,
  readTerminalSessionReceipt,
  registerTerminalTools,
  type RegisterTerminalToolsOptions,
  TerminalSessionManager,
  terminalStartSchema,
  TerminalStopUnconfirmedError,
} from '../../terminal/index.js';

const context = { conversationId: 'parent', runId: 'run-1', toolCallId: 'script:1' };
type Accepted = { result: { taskId: string; sessionId: string } };
const node = (text: string) => ({ command: process.execPath, args: ['-e', text] });
const cleanups: Array<() => Promise<void>> = [];

function setup(options: RegisterTerminalToolsOptions = {}) {
  const registry = new ToolRegistry();
  const manager = new TerminalSessionManager();
  const dispose = registerTerminalTools(registry, manager, options);
  const call = (name: string, args: Record<string, unknown>, invocation: ToolInvocationContext = context) => {
    const tool = registry.getTool(`terminal-${name}`) as (input: Record<string, unknown>, ctx: ToolInvocationContext) => Promise<unknown>;
    return tool(args, invocation);
  };
  cleanups.push(async () => {
    dispose();
    await options.backgroundTasks?.shutdown();
    for (const info of await manager.list()) {
      if (info.status === 'running' || info.status === 'stopping') await manager.cancel(info.sessionId);
    }
  });
  return { registry, manager, dispose, call };
}

function storageFixture() {
  const storage = new SQLiteAgentStorage();
  cleanups.push(async () => {
    storage.close();
  });
  return storage;
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('terminal-start', () => {
  it('pages long output without splitting Unicode or losing the session reference', async () => {
    const { call } = setup();
    const full = 'A'.repeat(7999) + '🌐' + '条目'.repeat(12000);
    const { result: receipt } = await call('start', {
      ...node(`process.stdout.write('A'.repeat(7999)+'🌐'+'条目'.repeat(12000))`),
      background: false,
    }) as { result: { sessionId: string; summary: string } };
    expect(receipt.summary).toContain(`terminal-get-output sessionId: ${receipt.sessionId}`);
    let offset = 0;
    let output = '';
    do {
      const { result } = await call('get-output', { sessionId: receipt.sessionId, offset }) as {
        result: { output: string; nextOffset?: number };
      };
      expect(Buffer.from(result.output).toString('utf8')).toBe(result.output);
      output += result.output;
      offset = result.nextOffset ?? 0;
    } while (offset);
    expect(output).toBe(full);
  });

  it('exposes one command schema with no model-supplied parent, and preserves replacement registrations', () => {
    const backgroundTasks = new BackgroundTaskService({ store: new MemoryBackgroundTaskStore(), nodeId: 'local' });
    const { registry, dispose } = setup({ backgroundTasks, nodeId: 'local', storage: storageFixture() });
    expect(registry.listTools().sort()).toEqual([
      'terminal-cancel',
      'terminal-follow',
      'terminal-get-output',
      'terminal-list',
      'terminal-respond',
      'terminal-signal',
      'terminal-start',
    ]);
    expect(registry.getToolParameterSchema('terminal-start')).toEqual(terminalStartSchema);
    expect(terminalStartSchema.properties.background.anyOf).toMatchObject([{ type: 'boolean' }, { type: 'object', required: ['resume'] }]);
    expect(terminalStartSchema.properties).not.toHaveProperty('parentConversationId');
    const replacement = vi.fn();
    registry.replaceTool('terminal-start', replacement);
    dispose();
    expect(registry.listTools()).toEqual(['terminal-start']);
    expect(registry.getTool('terminal-start')).toBe(replacement);
  });

  it.each([
    {},
    { command: 'sample "two words"' },
    { command: 'x', args: ['a', 2] },
    { command: 'x', env: { TEST: 0 } },
    { command: 'x', waitMode: 'detached' },
    { command: 'x', mode: 'await' },
    { command: 'x', timeoutMs: -1 },
    { command: 'x', shell: 'bash', args: [] },
    { command: 'x', parentConversationId: 'victim' },
  ])('rejects invalid or unavailable requests before launching: %j', async input => {
    const { manager, call } = setup();
    await expect(call('start', input)).resolves.toMatchObject({ error: expect.any(String) });
    expect(await manager.list()).toEqual([]);
  });

  it.each([true, { resume: 'wake up', yield: true }])('rejects explicit background %j without a service before launch', async background => {
    const { registry, manager, call } = setup();
    const start = vi.spyOn(manager, 'start');
    expect(registry.getToolParameterSchema('terminal-start')).toMatchObject({
      properties: { background: { enum: [false], default: false } },
    });
    await expect(call('start', { ...node(''), background })).resolves.toMatchObject({ error: expect.stringContaining('background task service') });
    expect(start).not.toHaveBeenCalled();
  });

  it('defaults to a foreground result when there is no task service', async () => {
    const { call, manager } = setup();
    const start = vi.spyOn(manager, 'start');
    const result = await call('start', node('console.log("progress");setTimeout(()=>console.log("finished"),100)'));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ mode: 'await' }));
    const { payload } = canonicalizeToolResult(result);
    expect(payload).toMatchObject({ done: true, exitCode: 0, stdout: 'progress\nfinished\n' });
    expect(payload).not.toHaveProperty('taskId');
  });

  it('keeps escaped foreground stream tails within the script JSON budget', async () => {
    const { call } = setup();
    const raw = await call('start', node(`process.stdout.write('\\x01'.repeat(12000));process.stderr.write('\\x02'.repeat(12000))`));
    expect(canonicalizeToolResult(raw).payload).toMatchObject({
      stdout: '\x01'.repeat(4000),
      stderr: '\x02'.repeat(4000),
      done: true,
      sessionId: expect.any(String),
    });
  });

  it('waits past progress for the last output and exit; argv, metacharacters and env stay literal', async () => {
    const { call } = setup();
    const literal = ['two words', '', '"quoted"', 'a&b', '$HOME', 'ends\\'];
    const input = node(`console.log('progress'); setTimeout(() => {
      console.log(JSON.stringify(process.argv.slice(1))); console.error(process.env.MEME_TEST); process.exitCode = 7;
    }, 100)`);
    input.args.push(...literal);
    expect(canonicalizeToolResult(await call('start', { ...input, background: false, env: { MEME_TEST: 'final stderr' } })).payload).toMatchObject({
      done: true,
      exitCode: 7,
      ok: false,
      stdout: `progress\n${JSON.stringify(literal)}\n`,
      stderr: 'final stderr\n',
      timedOut: false,
    });
  });

  it('uses the actual snapshot if a short process has settled when start returns', async () => {
    const { call, manager } = setup();
    const start = manager.start.bind(manager);
    vi.spyOn(manager, 'start').mockImplementationOnce(async options => {
      const launched = await start(options);
      await manager.waitForCompletion(launched.sessionId);
      return launched;
    });
    expect(await call('start', node('console.log("fast")'))).toMatchObject({ result: { done: true, status: 'exited', exitCode: 0, stdout: 'fast\n' } });
  });

  it('persists metadata before spawn; a stopped caller in that window cannot launch the command', async () => {
    const storage = storageFixture();
    const { call, manager } = setup({ storage, nodeId: 'local' });
    const controller = new AbortController();
    const append = storage.appendLocalEvent.bind(storage);
    vi.spyOn(storage, 'appendLocalEvent').mockImplementation(async event => {
      expect(event.kind).toBe('metadataPatch');
      expect(await manager.list()).toEqual([]);
      controller.abort(new Error('cancelled before admission'));
      return append(event);
    });
    await expect(call('start', node('console.log("never")'), { ...context, signal: controller.signal })).rejects.toThrow('cancelled before admission');
    expect(await manager.list()).toEqual([]);
  });

  it('deduplicates accepted work, survives caller abort during slow metadata and records one result without parent messages', async () => {
    const storage = storageFixture();
    const deliver = vi.fn(async () => true);
    const backgroundTasks = new BackgroundTaskService({ store: new MemoryBackgroundTaskStore(), nodeId: 'local', deliver });
    const { call, manager } = setup({ storage, nodeId: 'local', backgroundTasks });
    const owner = new AbortController();
    let unblock!: () => void;
    const barrier = new Promise<void>(resolve => {
      unblock = resolve;
    });
    const append = storage.appendLocalEvent.bind(storage);
    const events: string[] = [];
    vi.spyOn(storage, 'appendLocalEvent').mockImplementation(async event => {
      events.push(event.conversationId);
      if (event.kind === 'metadataPatch') await barrier;
      return append(event);
    });
    const request = node('console.log("fast");console.error("stderr-tail");process.exitCode=13');
    const [envelope, duplicate] = await Promise.all([
      call('start', request, { ...context, signal: owner.signal }) as Promise<Accepted>,
      call('start', request),
    ]);
    const accepted = envelope.result;
    try {
      owner.abort();
      expect(Object.keys(envelope)).toEqual(['result']);
      expect(accepted).toMatchObject({ kind: 'terminal', state: 'active', conversationId: 'parent' });
      expect(accepted.sessionId).toBeTruthy();
      expect(duplicate).toEqual(envelope);
      expect(await call('start', { ...request, background: true })).toMatchObject({ result: { taskId: accepted.taskId, sessionId: accepted.sessionId } });
      expect(await manager.list()).toEqual([]);
    } finally {
      unblock();
    }
    await vi.waitFor(async () => {
      expect(await backgroundTasks.get('parent', accepted.taskId)).toMatchObject({
        state: 'finished',
        ok: false,
        exitCode: 13,
        result: { summary: expect.stringContaining('stderr-tail') },
      });
    }, { timeout: 15_000 });
    const { resourceId } = await backgroundTasks.get('parent', accepted.taskId);
    expect(resourceId).toBe(accepted.sessionId);
    expect(resourceId).not.toBe(accepted.taskId);
    expect(await manager.list()).toHaveLength(1);
    expect(await readTerminalSessionReceipt(storage, resourceId!)).toMatchObject({ exitCode: 13, outputComplete: true });
    expect(events).toEqual(Array(4).fill(`terminal:${resourceId}`));
    expect(deliver).not.toHaveBeenCalled();
  });

  it('prevents cross-conversation inspection and control, and cancels an accepted job via its owner', async () => {
    const service = new BackgroundTaskService({ store: new MemoryBackgroundTaskStore(), nodeId: 'local' });
    const { call, manager } = setup({ backgroundTasks: service, storage: storageFixture(), nodeId: 'local' });
    const { result: { taskId } } = await call('start', node('console.log("ready");setTimeout(()=>{},20000)')) as Accepted;
    await vi.waitFor(async () => {
      expect((await manager.list()).length).toBe(1);
    });
    const { sessionId } = (await manager.list())[0];
    const other = { conversationId: 'other' };
    expect(await call('list', {}, other)).toEqual({ result: { sessions: [] } });
    for (const name of ['follow', 'get-output', 'respond', 'signal', 'cancel']) {
      expect(await call(name, { sessionId, input: 'stop' }, other)).toEqual({ error: 'Session not found' });
    }
    const observer = new AbortController();
    const observing = call('follow', { sessionId, untilExit: true }, { ...context, signal: observer.signal });
    observer.abort();
    await expect(observing).rejects.toMatchObject({ name: 'AbortError' });
    expect(manager.get(sessionId)?.status).toBe('running');
    expect(await call('cancel', { sessionId })).toMatchObject({ result: { ok: true, finalStatus: 'killed' } });
    expect(await service.get('parent', taskId)).toMatchObject({ state: 'cancelled' });
  });

  it('reads a bounded receipt after restart only through the owning task, without relaunching', async () => {
    const storage = storageFixture();
    const options = { store: storage.backgroundTaskStore, nodeId: 'local' };
    const service = new BackgroundTaskService(options);
    const first = setup({ storage, nodeId: 'local', backgroundTasks: service });
    const command = node('console.log("saved");process.exitCode=7');
    const { result: { taskId, sessionId } } = await first.call('start', command) as Accepted;
    await vi.waitFor(async () => {
      expect((await service.get('parent', taskId)).state).toBe('finished');
    }, { timeout: 15_000 });
    await service.shutdown();
    const restarted = new BackgroundTaskService(options);
    const { call, manager } = setup({ storage, nodeId: 'local', backgroundTasks: restarted });
    const start = vi.spyOn(manager, 'start');
    expect(await call('start', command)).toMatchObject({ result: { taskId, sessionId, state: 'finished' } });
    expect(await call('get-output', { sessionId })).toMatchObject({ error: expect.stringContaining('background-task-read') });
    expect(await call('get-output', { sessionId, taskId, limit: 3 })).toMatchObject({
      result: { source: 'receipt', sessionId, taskId, output: 'sav', nextOffset: 3, exitCode: 7 },
    });
    const read = vi.spyOn(storage, 'getMessageById');
    expect(await call('get-output', { sessionId: 'different', taskId })).toHaveProperty('error');
    await expect(call('get-output', { sessionId, taskId }, { conversationId: 'other' })).rejects.toThrow('background_task_not_found');
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValueOnce(null);
    expect(await call('get-output', { sessionId, taskId })).toMatchObject({ error: expect.stringContaining('No confirmed terminal receipt') });
    expect(start).not.toHaveBeenCalled();
  });

  it('only wakes explicitly and persists before delivery, including a failed command', async () => {
    const storage = storageFixture();
    const deliver = vi.fn(async () => true);
    const service = new BackgroundTaskService({ store: new MemoryBackgroundTaskStore(), nodeId: 'local', deliver });
    const { call } = setup({ backgroundTasks: service, storage, nodeId: 'local' });
    const { result: { taskId } } = await call('start', {
      ...node('for (let i=0;i<20;i++) console.log(i); console.error("last error");process.exitCode = 19'),
      background: { resume: 'inspect', yield: true },
    }) as Accepted;
    expect(service.consumeYield('parent', 'run-1')).toBe(true);
    await vi.waitFor(() => {
      expect(deliver).toHaveBeenCalledOnce();
    }, { timeout: 15_000 });
    const task = await service.get('parent', taskId);
    expect(task.result).toMatchObject({ ok: false, exitCode: 19, detailRef: `terminal:${task.resourceId}` });
    expect(await readTerminalSessionReceipt(storage, task.resourceId!)).toMatchObject({ outputComplete: true, exitCode: 19 });
    expect(await createTerminalReceiptReader(storage)(task)).toEqual(task.result);
    await service.drain('parent');
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('preserves a confirmed zero exit without claiming success after a failed output append', async () => {
    const storage = storageFixture();
    const append = storage.appendLocalEvent.bind(storage);
    vi.spyOn(storage, 'appendLocalEvent').mockImplementation(async event => {
      if (event.eventId.endsWith('-out-1')) throw new Error('private diagnostic');
      return append(event);
    });
    const service = new BackgroundTaskService({ store: new MemoryBackgroundTaskStore(), nodeId: 'local' });
    const { call } = setup({ backgroundTasks: service, storage, nodeId: 'local' });
    const { result: { taskId } } = await call('start', node('console.log("hello")')) as Accepted;
    await vi.waitFor(async () => {
      expect((await service.get('parent', taskId)).state).toBe('finished');
    }, { timeout: 15_000 });
    const task = await service.get('parent', taskId);
    expect(task.result).toMatchObject({ ok: false, exitCode: 0, summary: expect.stringContaining('[output incomplete]') });
    expect(task.result?.summary).not.toContain('private');
    expect(await createTerminalReceiptReader(storage)(task)).toEqual(task.result);
  });

  it('keeps an unconfirmed stop out of the completion and output-recovery paths', async () => {
    const storage = storageFixture();
    const onError = vi.fn();
    const service = new BackgroundTaskService({ store: new MemoryBackgroundTaskStore(), nodeId: 'local', onError });
    const { call, manager } = setup({ backgroundTasks: service, storage, nodeId: 'local' });
    const read = vi.spyOn(storage, 'getMessageById');
    const unconfirmed = new TerminalStopUnconfirmedError('resource');
    vi.spyOn(manager, 'start').mockImplementationOnce(async options => {
      await options.prepare?.('resource');
      return { sessionId: 'resource' };
    });
    vi.spyOn(manager, 'waitForCompletion').mockRejectedValueOnce(unconfirmed);
    const { result: { taskId } } = await call('start', node('')) as Accepted;
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledWith(unconfirmed);
    });
    const task = await service.get('parent', taskId);
    expect(task).toMatchObject({ state: 'stopping', issue: 'background_stop_unconfirmed' });
    expect(task.result).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('waits for real termination before rejecting a cancelled foreground command', async () => {
    const { call, manager } = setup();
    const owner = new AbortController();
    const reason = new Error('turn stopped');
    manager.onOutput(() => {
      owner.abort(reason);
    });
    await expect(call('start', {
      ...node('console.log("started");setTimeout(()=>{},20000)'),
      background: false,
    }, { ...context, signal: owner.signal })).rejects.toBe(reason);
    expect(await manager.list()).toMatchObject([{ status: 'killed' }]);
  });

  it('keeps interactivity separate from waiting', async () => {
    const { call } = setup({ askQuestion: async () => 'answer' });
    expect(
      await call('start', {
        ...node(`console.log('Question?');process.stdin.once('data', d=>{console.log(d.toString().trim());process.exit(0)})`),
        background: false,
        mode: 'interactive',
        timeoutMs: 15_000,
      }),
    ).toMatchObject({ result: { stdout: expect.stringContaining('answer'), exitCode: 0 } });
  });

  it('only saves explicitly replayable plain argv and reuses the managed, bound execution path', async () => {
    const store = new MemoryBackgroundTaskStore();
    const service = new BackgroundTaskService({ store, nodeId: 'local' });
    const options = { backgroundTasks: service, storage: storageFixture(), nodeId: 'local' };
    const { call, manager } = setup(options);
    const start = vi.spyOn(service, 'start').mockImplementation(async () => {
      throw new Error('inspected before launch');
    });
    const plain = { command: 'node', args: ['--version'] };
    const optedIn = { ...plain, safeToRestart: true };
    for (
      const input of [
        plain,
        { ...optedIn, env: { TOKEN: 'private' } },
        { ...optedIn, args: ['--token', 'private'] },
        { ...optedIn, args: ['https://user:pass@localhost'] },
        { ...optedIn, mode: 'interactive' },
        { command: 'echo ok', shell: 'bash', safeToRestart: true },
      ]
    ) {
      await expect(call('start', input)).rejects.toThrow('inspected before launch');
      expect(start.mock.lastCall?.[0].restart).toBeUndefined();
    }
    await expect(call('start', optedIn)).rejects.toThrow('inspected before launch');
    const restart = start.mock.lastCall?.[0].restart;
    expect(restart).toEqual(plain);
    start.mockRestore();
    const task = {
      taskId: 'task',
      kind: 'terminal',
      conversationId: 'parent',
      state: 'registered',
      label: 'portable',
      revision: 1,
      ownerNodeId: 'local',
      updatedAt: 1000,
      restart,
    } as const;
    expect(createTerminalRestartWork(manager, options, { ...task, state: 'active' })).toBeUndefined();
    expect(createTerminalRestartWork(manager, options, { ...task, restart: { ...plain, args: ['--password', 'abc'] } })).toBeUndefined();
    const work = createTerminalRestartWork(manager, options, task)!;
    const bindResource = vi.fn(async (_id: string) => {
      expect(await manager.list()).toEqual([]);
    });
    const result = await work({ taskId: task.taskId, signal: new AbortController().signal, bindResource });
    expect(result).toMatchObject({ ok: true, exitCode: 0, detailRef: `terminal:${bindResource.mock.calls[0][0]}` });
  });
});
