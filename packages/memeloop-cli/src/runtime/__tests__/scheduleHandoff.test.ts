import type { ScheduledTaskExecutionRunInput } from 'memeloop';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { createScheduleHandoff } from '../scheduleHandoff.js';

const stores: SQLiteAgentStorage[] = [];
const directories: string[] = [];
const coordinators: ReturnType<typeof createScheduleHandoff>['coordinator'][] = [];
function host(localPeerId: string, store = new SQLiteAgentStorage()) {
  if (!stores.includes(store)) stores.push(store);
  const runAgent = vi.fn(async (_input: ScheduledTaskExecutionRunInput) => {});
  const handoff = createScheduleHandoff({ localPeerId, store, runAgent, canSchedule: async () => true });
  coordinators.push(handoff.coordinator);
  const create = async (agentInstanceId: string, enabled = true) => {
    const task = await store.createScheduledTaskStore().create({
      agentInstanceId,
      agentDefinitionId: 'd',
      enabled,
      name: 'Check',
      schedule: { kind: 'at', wakeAtISO: new Date(Date.now() + 1000).toISOString() },
      executionNodeId: localPeerId,
      payload: { message: 'Review' },
    }, { localPeerId, remotePeerId: 'origin' });
    await handoff.coordinator.upsert(task);
    return task;
  };
  return { ...handoff, store, runAgent, create };
}

describe('schedule handoff on canonical SQLite', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    for (const coordinator of coordinators.splice(0)) coordinator.stopAll();
    for (const store of stores.splice(0)) store.close();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('reopens both files under strict schema validation and retains the source fence and staged batch', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'schedule-reopen-'));
    directories.push(directory);
    const open = (id: string) => host(id, new SQLiteAgentStorage({ filename: join(directory, `${id}.sqlite`) }));
    const source = open('a');
    const target = open('b');
    await source.create('root');
    const manifest = await source.freeze(['root'], 'persist');
    await target.accept(manifest);
    for (const coordinator of coordinators.splice(0)) coordinator.stopAll();
    for (const store of stores.splice(0)) store.close();
    const a = open('a');
    const b = open('b');
    await a.coordinator.restore();
    await b.coordinator.restore();
    expect(await a.freeze(['root'], 'persist')).toEqual(manifest);
    await expect(a.create('root')).rejects.toThrow('schedule_handoff_frozen');
    await vi.advanceTimersByTimeAsync(1001);
    expect(a.runAgent).not.toHaveBeenCalled();
    expect(b.runAgent).not.toHaveBeenCalled();
    await b.commit('persist');
    await vi.advanceTimersByTimeAsync(1);
    expect(b.runAgent).toHaveBeenCalledTimes(1);
  });

  it('fences the source even on restore, stages without running and catches up exactly once', async () => {
    const a = host('a');
    const b = host('b');
    const active = await a.create('root');
    await a.create('child', false);
    await a.create('other');
    const ids = ['root', 'child'];
    const value = await a.freeze(ids, 't');
    expect(value.tasks.map(item => item.agentInstanceId)).toEqual(ids);
    expect(await a.freeze(ids, 't')).toEqual(value);
    await expect(a.create('root')).rejects.toThrow('schedule_handoff_frozen');
    await expect(b.stage(['root'], 't', value)).rejects.toThrow('scope_mismatch');
    await b.stage(ids, 't', JSON.parse(JSON.stringify(value)));
    await b.accept(value);
    await expect(b.accept({ ...value, tasks: [] })).rejects.toThrow('conflict');
    await a.coordinator.restore();
    await b.coordinator.restore();
    await vi.advanceTimersByTimeAsync(2000);
    expect(a.runAgent).toHaveBeenCalledTimes(1);
    expect(a.runAgent.mock.calls[0][0].conversationId).toBe('other');
    expect(b.runAgent).not.toHaveBeenCalled();
    expect(await b.activate(ids, 't')).toEqual([]);
    await b.commit('t');
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.runAgent).toHaveBeenCalledTimes(1);
    expect(b.runAgent.mock.calls[0][0]).toMatchObject({
      taskId: active.id,
      occurrenceId: value.tasks[0].occurrenceId,
      message: 'Review',
    });
    const returning = await b.freeze(ids, 'back');
    expect(returning.tasks[0]).toMatchObject({ state: 'completed', runCount: 1 });
    expect(returning.tasks[1].enabled).toBe(false);
    await a.accept(returning);
    await a.commit('back');
    await a.coordinator.restore();
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.runAgent).toHaveBeenCalledTimes(1);
  });

  it('preserves retry time and occurrence across a staged restart', async () => {
    const a = host('a');
    const b = host('b');
    a.runAgent.mockRejectedValueOnce(new Error('offline'));
    await a.create('root');
    await vi.advanceTimersByTimeAsync(1000);
    const manifest = await a.freeze(['root'], 'retry');
    await b.accept(manifest);
    b.coordinator.stopAll();
    const restarted = host('b', b.store);
    await restarted.commit('retry');
    await vi.advanceTimersByTimeAsync(59_999);
    expect(restarted.runAgent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(restarted.runAgent.mock.calls[0][0]).toMatchObject({ attempt: 1, occurrenceId: a.runAgent.mock.calls[0][0].occurrenceId });
    expect(a.runAgent).toHaveBeenCalledTimes(1);
  });

  it('aborts pending dispatch and returns repair results without waking or retrying', async () => {
    const a = host('a');
    const b = host('b');
    a.runAgent.mockImplementationOnce(({ signal }) =>
      new Promise<void>(resolve => {
        signal.addEventListener('abort', () => {
          resolve();
        }, { once: true });
      })
    );
    const task = await a.create('root');
    await vi.advanceTimersByTimeAsync(1000);
    const value = await a.freeze(['root'], 'in-flight');
    expect(value.interrupted).toEqual([task.id]);
    value.heartbeats.push({
      conversationId: 'root',
      agentDefinitionId: 'd',
      nextRunAt: new Date().toISOString(),
      config: { enabled: true, intervalSeconds: 60, message: 'heartbeat' },
    });
    value.interrupted.push('__heartbeat:root');
    const receipt = await b.accept(value);
    expect(receipt.repairs.map(item => item.taskId)).toEqual([task.id, '__heartbeat:root']);
    expect(await b.commit('in-flight')).toEqual(receipt);
    await b.coordinator.restore();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.runAgent).toHaveBeenCalledTimes(1);
    expect(b.runAgent).not.toHaveBeenCalled();
    const returning = await b.freeze(['root'], 'return');
    expect(returning.heartbeats).toEqual(value.heartbeats);
    expect(returning.interrupted).toContain('__heartbeat:root');
  });

  it('stages before dependency checks and reports unsupported heartbeats and missing definitions together', async () => {
    const a = host('a');
    const store = new SQLiteAgentStorage();
    stores.push(store);
    const runAgent = vi.fn(async () => {});
    const b = createScheduleHandoff({ localPeerId: 'b', store, runAgent });
    coordinators.push(b.coordinator);
    const task = await a.create('root');
    const value = await a.freeze(['root'], 'missing');
    value.heartbeats.push({
      conversationId: 'root',
      agentDefinitionId: 'd',
      nextRunAt: new Date().toISOString(),
      config: { enabled: true, intervalSeconds: 60, message: 'heartbeat' },
    });
    const staged = await b.accept(value);
    expect(staged.repairs[0].result.summary).toContain('heartbeat unavailable');
    const result = await b.commit('missing');
    expect(result.repairs.map(item => item.taskId)).toEqual([task.id, '__heartbeat:root']);
    expect(await b.commit('missing')).toEqual(result);
    await b.coordinator.restore();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runAgent).not.toHaveBeenCalled();
  });
});
