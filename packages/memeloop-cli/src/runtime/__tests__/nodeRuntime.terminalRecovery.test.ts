import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SQLiteControlStore } from '../../orchestration/sqliteControlStore.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { TerminalSessionManager, TerminalStopUnconfirmedError } from '../../terminal/sessionManager.js';
import { prepareTerminalSessionStorage } from '../../terminal/sessionStorage.js';
import { createNodeRuntime } from '../nodeRuntime.js';

async function setup(dataDir?: string, terminalManager = new TerminalSessionManager()) {
  const storage = new SQLiteAgentStorage();
  const node = await createNodeRuntime({
    dataDir,
    storage,
    terminalManager,
    localNodeId: 'local',
    llmProvider: { name: 'test', chat: async () => 'ok' },
    includeVscodeCli: false,
    projectMemory: '',
    modelGateway: { enabled: false, routeLoops: false },
  });
  onTestFinished(async () => {
    await node.stop();
    storage.close();
  });
  return { storage, terminalManager, node };
}

it('leaves legacy pending and expired Running tool records untouched across startup and background restore', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'memeloop-legacy-tools-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const previous = new SQLiteControlStore({ filename: join(dataDir, 'control.db'), authorizer: { authorize() {} } });
  const actor = { id: 'controller/legacy', kind: 'controller' } as const;
  const type = { apiVersion: 'execution.memeloop.io/v1alpha1', kind: 'ToolOperation' };
  const pending = { ...type, name: 'pending' };
  const running = { ...type, name: 'running' };
  const spec = { toolRef: { name: 'terminal-start' }, input: { command: 'node', args: ['--version'] } };
  const before = await (async () => {
    try {
      const created = await previous.create(actor, { ...type, metadata: { name: pending.name }, spec });
      const claimed = await previous.create(actor, { ...type, metadata: { name: running.name }, spec });
      const expired = await previous.updateStatus(actor, running, {
        phase: 'Running',
        executionClaim: { expiresAt: '2020-01-01T00:00:00Z' },
      }, { resourceVersion: claimed.metadata.resourceVersion });
      return [created, expired];
    } finally {
      await previous.close();
    }
  })();

  const manager = new TerminalSessionManager();
  const start = vi.spyOn(manager, 'start').mockRejectedValue(new Error('unexpected replay'));
  const { node } = await setup(dataDir, manager);
  await node.backgroundTasks!.restore();
  expect(await Promise.all([node.controlStore!.get(pending), node.controlStore!.get(running)])).toEqual(before);
  expect(start).not.toHaveBeenCalled();
});

it('does not report a stopping session as completed when process tree exit is unconfirmed', async () => {
  const { terminalManager, node } = await setup();
  vi.spyOn(terminalManager, 'get').mockReturnValue({
    sessionId: 'session',
    command: 'test',
    cwd: '.',
    status: 'stopping',
    exitCode: null,
    startedAt: 1,
  });
  const error = new TerminalStopUnconfirmedError('session');
  vi.spyOn(terminalManager, 'waitForCompletion').mockRejectedValue(error);
  await expect(node.context.agentToolLoop!.waitForTerminalSession!('session')).rejects.toBe(error);
});

it('does not load restart policy or launch work for an already bound session with no receipt', async () => {
  const { storage, terminalManager, node } = await setup();
  await storage.backgroundTaskStore.commit([{
    conversationId: 'chat',
    version: 1,
    tasks: [{
      conversationId: 'chat',
      ownerNodeId: 'local',
      kind: 'terminal',
      taskId: 'task',
      label: 'test',
      updatedAt: 1,
      revision: 1,
      state: 'registered',
      resourceId: 'bound',
      restart: { command: 'node', args: ['--version'] },
    }],
  }]);
  // The repair notification has its own delivery policy, independent of replay.
  vi.spyOn(node.runtime, 'deliverBackgroundEvent').mockResolvedValue(true);
  const lookup = vi.spyOn(storage, 'getConversationMeta');
  const start = vi.spyOn(terminalManager, 'start');
  const read = vi.spyOn(storage, 'getMessageById');
  await node.backgroundTasks!.restore();
  expect(read).toHaveBeenCalledWith('terminal:bound', 'term-done-bound');
  expect(lookup).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(await node.backgroundTasks!.get('chat', 'task')).toMatchObject({ state: 'needsRepair' });
});

it('resumes once from a hidden terminal receipt without scanning output or relaunching', async () => {
  const { storage, terminalManager, node } = await setup();
  const sink = await prepareTerminalSessionStorage(storage, 'local', 'bound');
  await sink.finish({
    sessionId: 'bound',
    status: 'exited',
    exitCode: 0,
    startedAt: 1,
    exitedAt: 2,
    lastSeq: 0,
    outputComplete: true,
    truncatedOutput: '',
  });
  await storage.backgroundTaskStore.commit([{
    conversationId: 'chat',
    version: 1,
    tasks: [{
      conversationId: 'chat',
      ownerNodeId: 'local',
      kind: 'terminal',
      taskId: 'task',
      label: 'test',
      updatedAt: 1,
      revision: 1,
      state: 'active',
      resourceId: 'bound',
      resume: 'inspect status',
    }],
  }]);
  const deliver = vi.spyOn(node.runtime, 'deliverBackgroundEvent').mockResolvedValue(true);
  const start = vi.spyOn(terminalManager, 'start');
  const read = vi.spyOn(storage, 'getMessageById');
  const scan = vi.spyOn(storage, 'getFullContentMessagePage');
  await node.backgroundTasks!.restore();
  await node.backgroundTasks!.restore();
  expect(read).toHaveBeenCalledOnce();
  expect(scan).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(deliver).toHaveBeenCalledOnce();
  expect(deliver.mock.calls[0][0]).toMatchObject({
    conversationId: 'chat',
    prompt: 'inspect status',
    results: [{ taskId: 'task', result: { ok: true, exitCode: 0 } }],
  });
});
