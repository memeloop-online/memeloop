import { describe, expect, it, vi } from 'vitest';
import { canonicalizeToolResult } from '../../tools/structuredToolResult.js';
import { BackgroundTaskService, MemoryBackgroundTaskStore, parseBackground } from '../backgroundTasks.js';
import type { BackgroundDelivery, BackgroundResult, BackgroundWork } from '../backgroundTasks.js';

const input = { conversationId: 'c', runId: 'run', kind: 'agent', label: 'Review' } as const;
const ok = { ok: true, summary: 'done' };
function pending() {
  let finish!: (result: BackgroundResult) => void;
  const promise = new Promise<BackgroundResult>(resolve => {
    finish = resolve;
  });
  return { promise, finish };
}
function setup() {
  const store = new MemoryBackgroundTaskStore();
  const deliver = vi.fn(async (_event: BackgroundDelivery) => true);
  const service = new BackgroundTaskService({ store, nodeId: 'A', deliver });
  return { store, service, deliver };
}

describe('execution node background work', () => {
  it('accepts the original cancellation receipt after the host binds its process handle', async () => {
    const { service } = setup();
    const bound = pending();
    const receipt = await service.start({ ...input, kind: 'terminal' }, async ({ bindResource, signal }) => {
      await bindResource('terminal-1');
      bound.finish(ok);
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => {
          resolve();
        }, { once: true });
      });
      return ok;
    });
    await bound.promise;
    expect(await service.get('c', receipt.taskId)).toMatchObject({ resourceId: 'terminal-1' });
    const cancelled = await service.cancel('c', receipt.taskId, receipt.revision, 'cancel-1');
    expect(cancelled.state).toBe('cancelled');
    expect(await service.cancel('c', receipt.taskId, receipt.revision, 'cancel-1')).toEqual(cancelled);
  });

  it('does not recover or drain jobs belonging to another node in a shared CLI data directory', async () => {
    const { service, store, deliver } = setup();
    deliver.mockResolvedValue(false);
    const receipt = await service.start({ ...input, background: { resume: 'Review' } }, async () => ok);
    await vi.waitFor(() => {
      expect(deliver).toHaveBeenCalledTimes(1);
    });
    const stranger = new BackgroundTaskService({ nodeId: 'other', store, deliver });
    await stranger.restore();
    await stranger.drain('c');
    await expect(stranger.cancel('c', receipt.taskId)).rejects.toThrow('handoff');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await service.get('c', receipt.taskId)).delivery).toBe('pending');
  });

  it('returns strict JSON receipts and rejects reuse of a call id for a different operation', async () => {
    const { service } = setup();
    const key = { ...input, toolCallId: 'call' };
    const receipt = await service.start(key, async () => ({ ...ok, exitCode: 0, detailRef: undefined }));
    expect(canonicalizeToolResult({ result: receipt }).payload).toEqual(receipt);
    await expect(service.schedule({ ...key, afterTasks: [receipt.taskId], resume: 'Join' })).rejects.toThrow('request_conflict');
    await vi.waitFor(async () => {
      expect((await service.get('c', receipt.taskId)).state).toBe('finished');
    });
    const result = await service.get('c', receipt.taskId);
    expect(canonicalizeToolResult({ result }).payload).toMatchObject({ result: { ...ok, exitCode: 0 } });
    const page = await service.list('c');
    expect(canonicalizeToolResult({ result: page }).payload).toEqual(page);
  });

  it('does not start an accepted manifest before release; resumes interrupted activation once', async () => {
    const { service, deliver } = setup();
    const store = new MemoryBackgroundTaskStore();
    const activate = vi.fn()
      .mockRejectedValueOnce(new Error('power loss'))
      .mockResolvedValue([{ taskId: 'alarm', label: 'alarm', result: { ok: false, summary: 'unknown' } }]);
    const options = { store, nodeId: 'B', deliver, activate };
    const handoff = { fromNodeId: 'A', toNodeId: 'B', transferId: 'migration', conversationId: 'c' };
    const target = new BackgroundTaskService(options);
    await target.accept(handoff, await service.prepare(handoff));
    await new BackgroundTaskService(options).restore();
    expect(activate).not.toHaveBeenCalled();
    await service.release(handoff);
    await expect(target.commit(handoff)).rejects.toThrow('power loss');
    const restarted = new BackgroundTaskService(options);
    await expect(restarted.assertOwner('c')).rejects.toThrow('handoff');
    await restarted.restore();
    await restarted.commit(handoff);
    await restarted.restore();
    expect(activate).toHaveBeenCalledTimes(2);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await restarted.transferState('c'))?.phase).toBe('committed');
  });

  it('recovers a terminal exit persisted just before the host lost power', async () => {
    const { service, store, deliver } = setup();
    const waiting = pending();
    const a = await service.start({ ...input, kind: 'terminal', background: { resume: 'Analyze' } }, async ({ bindResource }) => {
      await bindResource('term');
      return waiting.promise;
    });
    await vi.waitFor(async () => {
      expect((await service.get('c', a.taskId)).resourceId).toBe('term');
    });
    const restart = vi.fn();
    const readReceipt = vi.fn(async () => ({ ...ok, exitCode: 0 }));
    const reboot = new BackgroundTaskService({ store, nodeId: 'A', deliver, readReceipt, restart });
    await reboot.restore();
    expect(readReceipt).toHaveBeenCalledTimes(1);
    expect(restart).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await reboot.get('c', a.taskId)).exitCode).toBe(0);
    waiting.finish(ok);
  });
  it('moves detached descendants, never restarts the source and reports all unportable work once', async () => {
    const { service, store, deliver } = setup();
    const targetStore = new MemoryBackgroundTaskStore();
    const restart = vi.fn(async () => async () => ok);
    const target = new BackgroundTaskService({ store: targetStore, nodeId: 'B', deliver, restart });
    let stopped = 0;
    const run: BackgroundWork = ({ signal }) =>
      new Promise(resolve => {
        signal.addEventListener('abort', () => {
          stopped++;
          resolve({ ok: false, summary: 'interrupted' });
        }, { once: true });
      });
    const root = await service.start({ ...input, childConversationId: 'child' }, run);
    const nested = await service.start({ ...input, conversationId: 'child', kind: 'terminal' }, run);
    const portable = await service.start({ ...input, kind: 'terminal', restart: { command: 'fixture', args: [] } }, run);
    const handoff = { fromNodeId: 'A', toNodeId: 'B', transferId: 'x', conversationId: 'c' };
    const manifest = await service.prepare(handoff);
    expect(stopped).toBe(3);
    await expect(service.start(input, run)).rejects.toThrow('handoff');
    await expect(target.accept(handoff, { ...manifest, conversations: manifest.conversations.slice(0, 1) })).rejects.toThrow('incomplete');
    await target.accept(handoff, JSON.parse(JSON.stringify(manifest)));
    await target.restore();
    expect(restart).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    await service.release(handoff);
    await service.release(handoff);
    await new BackgroundTaskService({ store, nodeId: 'A', deliver, restart }).restore();
    expect(restart).not.toHaveBeenCalled();
    await target.commit(handoff);
    await target.commit(handoff);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][0].results.map(item => item.taskId)).toEqual([root.taskId, nested.taskId]);
    expect(restart).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => {
      expect((await target.get('c', portable.taskId)).ok).toBe(true);
    });
    expect((await target.get('child', nested.taskId)).state).toBe('needsRepair');
    expect((await service.transferState('child'))?.phase).toBe('released');
  });

  it('does not reactivate a stopped transfer when the source restarts mid-handoff', async () => {
    const { service, store, deliver } = setup();
    const handoff = { fromNodeId: 'A', toNodeId: 'B', transferId: 'x', conversationId: 'c' };
    await service.prepare(handoff);
    const reboot = new BackgroundTaskService({ store, nodeId: 'A', deliver });
    await reboot.restore();
    await expect(reboot.start(input, async () => ok)).rejects.toThrow('handoff');
    await expect(reboot.release({ ...handoff, transferId: 'other' })).rejects.toThrow('not_prepared');
    await reboot.release(handoff);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('retries a lost commit receipt with the persisted move on reboot and stops retrying after acknowledgment', async () => {
    vi.useFakeTimers();
    try {
      const { service, store } = setup();
      const transfer = { fromNodeId: 'A', toNodeId: 'B', transferId: 't', conversationId: 'c' };
      await service.prepare(transfer);
      await service.release(transfer);
      const reboot = new BackgroundTaskService({ store, nodeId: 'A' });
      const move = vi.fn(async () => reboot.acknowledgeMove(transfer)).mockRejectedValueOnce(new Error('offline'));
      reboot.bindMove(move);
      await reboot.restore();
      await reboot.restore();
      await vi.advanceTimersByTimeAsync(1000);
      expect(move).toHaveBeenCalledTimes(1);
      expect(move).toHaveBeenCalledWith(transfer);
      await vi.advanceTimersByTimeAsync(2000);
      expect(move).toHaveBeenCalledTimes(2);
      expect(move).toHaveBeenLastCalledWith(transfer);
      await reboot.shutdown();
      const again = new BackgroundTaskService({ store, nodeId: 'A' });
      again.bindMove(move);
      await again.restore();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(move).toHaveBeenCalledTimes(2);
      await expect(again.assertOwner('c')).rejects.toThrow('handoff');
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts concurrent work once and isolates accepted jobs from parent cancellation', async () => {
    const { service, deliver } = setup();
    const signal = new AbortController();
    const waiting = pending();
    const signals: AbortSignal[] = [];
    const run: BackgroundWork = async task => {
      signals.push(task.signal);
      return waiting.promise;
    };
    const launch = (toolCallId: string) => service.start({ ...input, toolCallId, signal: signal.signal }, run);
    const [a, b, c, retry] = await Promise.all(['a', 'b', 'c', 'a'].map(launch));
    expect(retry.taskId).toEqual(a.taskId);
    expect(signals.length).toBe(3);
    signal.abort();
    expect(signals.every(item => !item.aborted)).toBe(true);
    await expect(launch('not-accepted')).rejects.toThrow();
    waiting.finish(ok);
    await vi.waitFor(async () => {
      expect((await service.list('c')).items.every(item => item.ok)).toBe(true);
    });
    expect(deliver).not.toHaveBeenCalled();
    const page = await service.list('c', { limit: 2 });
    expect(page.items.map(task => task.taskId)).toEqual([c.taskId, b.taskId]);
    expect((await service.list('c', { cursor: page.nextCursor })).items[0].taskId).toBe(a.taskId);
  });

  it('only joins selected tasks and handles late joins, duplicate ids, failure and one yield', async () => {
    const { service, deliver } = setup();
    const a = await service.start(input, async () => ok);
    const waiting = pending();
    const b = await service.start(input, async () => waiting.promise);
    const c = await service.start(input, async () => ({ ok: false, summary: 'failed' }));
    await vi.waitFor(async () => {
      expect((await service.get('c', c.taskId)).state).toBe('finished');
    });
    await service.schedule({ ...input, afterTasks: [c.taskId, a.taskId, c.taskId], resume: 'Review', yield: true });
    expect(service.consumeYield('c', 'run')).toBe(true);
    expect(service.consumeYield('c', 'run')).toBe(false);
    await vi.waitFor(() => {
      expect(deliver).toHaveBeenCalledTimes(1);
    });
    expect(deliver.mock.calls[0][0].results.map(entry => entry.result.summary)).toEqual(['failed', 'done']);
    expect((await service.get('c', b.taskId)).state).toBe('active');
    waiting.finish(ok);
    await expect(service.schedule({ ...input, afterTasks: ['unknown'], resume: 'No' })).rejects.toThrow('not_found');
  });

  it('cancelling a join does not cancel the command, cancelling work waits for actual completion', async () => {
    const { service, deliver } = setup();
    const waiting = pending();
    let aborted = false;
    const a = await service.start({ ...input, kind: 'terminal' }, async ({ signal }) => {
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      return waiting.promise;
    });
    const join = await service.schedule({ ...input, afterTasks: [a.taskId], resume: 'Never' });
    await service.cancel('c', join.taskId);
    expect(aborted).toBe(false);
    const stopping = service.cancel('c', a.taskId);
    await vi.waitFor(() => {
      expect(aborted).toBe(true);
    });
    expect((await service.get('c', a.taskId)).state).toBe('stopping');
    waiting.finish(ok);
    expect((await stopping).state).toBe('cancelled');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('retries a frozen event with the same id after restart without re-executing work', async () => {
    const { service, store, deliver } = setup();
    deliver.mockResolvedValueOnce(false);
    const work = vi.fn(async () => ok);
    await service.start({ ...input, background: { resume: 'Review' } }, work);
    await vi.waitFor(() => {
      expect(deliver).toHaveBeenCalledTimes(1);
    });
    const restarted = new BackgroundTaskService({ store, nodeId: 'A', deliver });
    await restarted.restore();
    await restarted.restore();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[1]).toEqual(deliver.mock.calls[0]);
    expect(work).toHaveBeenCalledTimes(1);
    expect((await restarted.list('c')).items[0].delivery).toBe('accepted');
  });

  it('rejects malformed settings and unsupported wake requests before launching', async () => {
    expect(() => parseBackground({ resume: '  ' })).toThrow();
    expect(() => parseBackground({ resume: 'yes', match: '' })).toThrow();
    const service = new BackgroundTaskService({ store: new MemoryBackgroundTaskStore(), nodeId: 'A' });
    const work = vi.fn(async () => ok);
    await expect(service.start({ ...input, background: { resume: 'Review' } }, work)).rejects.toThrow('unavailable');
    expect(work).not.toHaveBeenCalled();
  });
});
