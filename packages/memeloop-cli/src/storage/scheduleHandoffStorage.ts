import type { Database } from 'better-sqlite3';
import { checkScheduleScope, readSchedules, type ScheduledTask, type ScheduleManifest, type ScheduleRepair } from 'memeloop';

interface Batch {
  phase: 'frozen' | 'accepted' | 'committed';
  manifest: ScheduleManifest;
  repairs: ScheduleRepair[];
}

interface Fence {
  transferId: string;
  generation: number;
  phase: Batch['phase'];
}

// Local settings are part of the canonical schema and covered by writer fencing.
const batchPrefix = 'memeloop:schedule:batch:';
const scopePrefix = 'memeloop:schedule:scope:';

export function createSQLiteScheduleHandoffStore(localPeerId: string, port: {
  db: Database;
  write: <T>(work: () => T) => T;
  get(key: string): string | null;
  set(key: string, value: string): void;
  tasksFor: (id: string) => ScheduledTask[];
  insert(task: ScheduledTask): void;
  canSchedule: (id: string, definitionId: string) => Promise<boolean>;
}) {
  const { db, write, tasksFor, canSchedule } = port;
  write(() => {
    // Also fence previously issued RPCs racing the snapshot, including creates
    // for conversations which did not have any schedules when frozen.
    for (const op of ['INSERT', 'UPDATE']) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS schedule_guard_${op} BEFORE ${op} ON scheduled_agent_tasks
        WHEN EXISTS (SELECT 1 FROM local_conversation_settings
          WHERE key = '${scopePrefix}' || NEW.agentInstanceId AND json_extract(value, '$.phase') != 'committed')
        BEGIN SELECT RAISE(ABORT, 'schedule_handoff_frozen'); END;
      `);
    }
  });
  function scope(id: string): Fence | undefined {
    const value = port.get(scopePrefix + id);
    return value ? JSON.parse(value) as Fence : undefined;
  }
  const blocked = (id: string) => {
    const fence = scope(id);
    return !!fence && fence.phase !== 'committed';
  };
  function load(transferId: string): Batch | undefined {
    const value = port.get(batchPrefix + transferId);
    if (!value) return undefined;
    const batch = JSON.parse(value) as Batch;
    batch.manifest = readSchedules(batch.manifest);
    return batch;
  }
  function save(batch: Batch) {
    const { manifest: { transferId, generation, conversationIds }, phase } = batch;
    port.set(batchPrefix + transferId, JSON.stringify(batch));
    for (const id of conversationIds) port.set(scopePrefix + id, JSON.stringify({ transferId, generation, phase }));
  }

  function freeze(ids: string[], transferId: string, interrupted: (task: ScheduledTask) => boolean) {
    return write(() => {
      const existing = load(transferId);
      if (existing) {
        checkScheduleScope(existing.manifest, ids, transferId);
        if (existing.phase !== 'frozen') throw new Error('schedule_handoff_conflict');
        return existing.manifest;
      }
      const tasks: ScheduledTask[] = [];
      const heartbeats: ScheduleManifest['heartbeats'] = [];
      const interruptedHeartbeats: string[] = [];
      const previous = new Map<string, ScheduleManifest>();
      let generation = 1;
      for (const id of ids) {
        const fence = scope(id);
        if (fence) {
          if (fence.phase !== 'committed') throw new Error('schedule_handoff_frozen');
          generation = Math.max(generation, fence.generation + 1);
          // An unsupported heartbeat is still owned work on the return trip.
          const batch = previous.get(fence.transferId) ?? load(fence.transferId)!.manifest;
          previous.set(fence.transferId, batch);
          const beat = batch.heartbeats.find(item => item.conversationId === id);
          if (beat) {
            heartbeats.push(beat);
            const key = `__heartbeat:${id}`;
            if (batch.interrupted.includes(key)) interruptedHeartbeats.push(key);
          }
        }
        tasks.push(...tasksFor(id));
        db.prepare(`UPDATE scheduled_agent_tasks SET enabled = 0, state = 'archived',
          executionRevision = executionRevision + 1, updatedAt = ?
          WHERE agentInstanceId = ? AND executionNodeId = ?`).run(new Date().toISOString(), id, localPeerId);
      }
      const manifest = readSchedules({
        version: 1,
        transferId,
        fromNodeId: localPeerId,
        generation,
        conversationIds: ids,
        tasks,
        heartbeats,
        interrupted: [...interruptedHeartbeats, ...tasks.filter(interrupted).map(task => task.id)],
      });
      save({ manifest, phase: 'frozen', repairs: [] });
      return manifest;
    });
  }

  function accept(manifest: ScheduleManifest, repairs: ScheduleRepair[]) {
    return write(() => {
      if (manifest.fromNodeId === localPeerId) throw new Error('schedule_handoff_wrong_target');
      const existing = load(manifest.transferId);
      if (existing) {
        if (existing.phase === 'frozen' || JSON.stringify(existing.manifest) !== JSON.stringify(manifest)) throw new Error('schedule_handoff_conflict');
        return { repairs: existing.repairs };
      }
      for (const id of manifest.conversationIds) {
        const fence = scope(id);
        if (fence && (fence.phase !== 'frozen' || fence.generation >= manifest.generation)) throw new Error('schedule_handoff_conflict');
        if (tasksFor(id).some(task => !fence || task.state !== 'archived')) throw new Error('schedule_handoff_local_tasks');
      }
      for (const task of manifest.tasks) {
        const row = db.prepare<[string], { agentInstanceId: string; executionNodeId: string }>(
          'SELECT agentInstanceId, executionNodeId FROM scheduled_agent_tasks WHERE taskId = ?',
        ).get(task.id);
        if (row && (row.agentInstanceId !== task.agentInstanceId || row.executionNodeId !== localPeerId)) throw new Error('schedule_handoff_id_conflict');
      }
      save({ manifest, phase: 'accepted', repairs });
      return { repairs };
    });
  }

  function commit(transferId: string, repairs: ScheduleRepair[]) {
    return write(() => {
      const batch = load(transferId);
      if (!batch || batch.phase === 'frozen') throw new Error('schedule_handoff_not_accepted');
      if (batch.phase === 'committed') return { repairs: batch.repairs, tasks: [] };
      for (const id of batch.manifest.conversationIds) {
        if (scope(id)?.transferId !== transferId) throw new Error('schedule_handoff_conflict');
      }
      save({ ...batch, phase: 'committed', repairs });
      const tasks = batch.manifest.tasks.map(source => {
        const repair = repairs.find(item => item.taskId === source.id);
        const task: ScheduledTask = {
          ...source,
          executionNodeId: localPeerId,
          executionNodeLabel: undefined,
          updatedAt: new Date().toISOString(),
          executionRevision: (source.executionRevision ?? 0) + 2,
          ...(repair && { enabled: false, state: 'paused' as const, lastError: repair.result.summary }),
        };
        // Replace only this conversation's previous frozen projection.
        db.prepare(`DELETE FROM scheduled_agent_tasks WHERE taskId = ? AND agentInstanceId = ?
          AND executionNodeId = ? AND state = 'archived'`).run(task.id, task.agentInstanceId, localPeerId);
        port.insert(task);
        return task;
      });
      return { repairs, tasks };
    });
  }
  return { blocked, load, freeze, accept, commit, canSchedule };
}
