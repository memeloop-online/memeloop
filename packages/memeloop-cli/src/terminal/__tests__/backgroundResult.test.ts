import { BackgroundTaskService, createLocalMessageDraft, MemoryBackgroundTaskStore } from 'memeloop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { createTerminalReceiptReader, prepareTerminalSessionStorage, terminalReceiptToBackgroundResult, type TerminalSessionReceipt } from '../index.js';

const exit: TerminalSessionReceipt = {
  sessionId: 'current',
  status: 'exited',
  exitCode: 0,
  startedAt: 10,
  exitedAt: 20,
  lastSeq: 1,
  outputComplete: true,
  truncatedOutput: 'x'.repeat(3000) + 'last line',
};

describe('shared terminal completion and recovery', () => {
  let storage: SQLiteAgentStorage;
  beforeEach(() => {
    storage = new SQLiteAgentStorage();
  });
  afterEach(() => {
    storage.close();
  });

  async function persist(id: string, value: unknown) {
    await prepareTerminalSessionStorage(storage, 'local', id);
    const content = JSON.stringify(value);
    await storage.appendLocalEvent(createLocalMessageDraft({
      conversationId: `terminal:${id}`,
      messageId: `term-done-${id}`,
      turnId: `terminal-turn:${id}`,
      role: 'tool',
      originNodeId: 'local',
      timestamp: 20,
      content,
      parts: [{ type: 'tool-result', toolName: 'terminal', result: content }],
    }));
  }

  it.each(
    [
      [exit, true],
      [{ ...exit, outputComplete: false }, false],
      [{ ...exit, exitCode: 9 }, false],
      [{ ...exit, status: 'killed', timedOut: true, exitCode: null }, false],
      [{ ...exit, status: 'failed', errorCode: 'ENOENT', exitCode: null }, false],
    ] as const,
  )('reproduces the bounded live result from the stored receipt (case %#)', async (receipt, ok) => {
    await persist('current', receipt);
    const result = await createTerminalReceiptReader(storage)({ kind: 'terminal', resourceId: 'current' });
    expect(result).toEqual(terminalReceiptToBackgroundResult(receipt));
    expect(result).toMatchObject({ ok, exitCode: receipt.exitCode, detailRef: 'terminal:current' });
    expect(result?.summary).toContain(`exitCode: ${receipt.exitCode ?? 'null'}`);
    expect(result?.summary).toContain('[... truncated ...]');
    expect(result?.summary.endsWith('last line')).toBe(true);
    expect(result?.summary.length).toBeLessThanOrEqual(2048);
  });

  it('never consumes an unbound, malformed, or previous-attempt receipt', async () => {
    const read = createTerminalReceiptReader(storage);
    const get = vi.spyOn(storage, 'getMessageById');
    expect(await read({ kind: 'agent', resourceId: 'current' })).toBeUndefined();
    expect(await read({ kind: 'terminal' })).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    await persist('current', { ...exit, sessionId: 'previous' });
    await persist('broken', { ...exit, sessionId: 'broken', outputComplete: 'true' });
    await persist('pending', { ...exit, sessionId: 'pending', status: 'stopping' });
    for (const resourceId of ['current', 'missing', 'broken', 'pending']) {
      expect(await read({ kind: 'terminal', resourceId })).toBeUndefined();
    }
  });

  it('restores a legacy exit conservatively and leaves an unverified stop unresolved without restarting either command', async () => {
    await persist('legacy', { ...exit, sessionId: 'legacy', outputComplete: undefined });
    await persist('unknown', { ...exit, sessionId: 'unknown', status: 'failed', exitCode: null, errorCode: 'background_stop_unconfirmed' });
    const store = new MemoryBackgroundTaskStore();
    const common = {
      conversationId: 'chat',
      kind: 'terminal' as const,
      label: 'test',
      ownerNodeId: 'local',
      updatedAt: 10,
      revision: 1,
      restart: { command: 'node', args: ['--version'] },
    };
    await store.commit([{
      conversationId: 'chat',
      version: 1,
      tasks: [
        { ...common, taskId: 'first', resourceId: 'legacy', state: 'registered' },
        { ...common, taskId: 'second', resourceId: 'unknown', state: 'stopping' },
      ],
    }]);
    const restart = vi.fn();
    const service = new BackgroundTaskService({ store, nodeId: 'local', readReceipt: createTerminalReceiptReader(storage), restart });
    await service.restore();
    expect(await service.get('chat', 'first')).toMatchObject({
      state: 'finished',
      ok: false,
      exitCode: 0,
      result: { summary: expect.stringContaining('[output incomplete]') },
    });
    expect(await service.get('chat', 'second')).toMatchObject({ state: 'needsRepair', issue: 'background_stop_unconfirmed' });
    expect(restart).not.toHaveBeenCalled();
  });
});
