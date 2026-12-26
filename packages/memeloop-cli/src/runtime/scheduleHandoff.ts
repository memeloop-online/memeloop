import {
  checkScheduleScope,
  inspectSchedules,
  readSchedules,
  type ScheduledTask,
  ScheduledTaskExecutionCoordinator,
  type ScheduledTaskExecutionCoordinatorOptions,
} from 'memeloop';
import type { SQLiteAgentStorage } from '../storage/sqliteStorage.js';

export type { ScheduleManifest, ScheduleRepair } from 'memeloop';

/** Use `coordinator` for the daemon's existing restore, RPC and shutdown paths.
 * `commit` is a target-only operation, after authenticated release by the host. */
export function createScheduleHandoff(
  options: ScheduledTaskExecutionCoordinatorOptions & {
    canSchedule?: (conversationId: string, definitionId: string) => Promise<boolean>;
  },
) {
  const source = options.store as Partial<Pick<SQLiteAgentStorage, 'createScheduleHandoffStore'>>;
  if (!source.createScheduleHandoffStore) throw new Error('schedule_handoff_requires_sqlite');
  const storage = source.createScheduleHandoffStore(options.localPeerId);
  const runs = new Map<string, { conversationId: string; occurrenceId: string; attempt: number; done: Promise<void> }>();
  class FencedCoordinator extends ScheduledTaskExecutionCoordinator {
    override async upsert(task: ScheduledTask, call?: { signal?: AbortSignal }) {
      if (storage.blocked(task.agentInstanceId)) return;
      await super.upsert(task, call);
      // A page or the planner's CAS can finish after cancelConversation.
      if (storage.blocked(task.agentInstanceId)) this.remove(task.id);
    }
  }
  const coordinator: ScheduledTaskExecutionCoordinator = new FencedCoordinator({
    ...options,
    store: {
      listRunnablePage: page => options.store.listRunnablePage(page),
      async updateExecution(identity, patch, call) {
        if (storage.blocked(identity.agentInstanceId)) return null;
        const updated = await options.store.updateExecution(identity, patch, call);
        if (updated && patch.lastRunAt) runs.delete(identity.taskId);
        return updated;
      },
    },
    async runAgent(input) {
      const { taskId, conversationId, occurrenceId, attempt, signal } = input;
      const done = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        if (storage.blocked(conversationId)) throw new Error('schedule_handoff_frozen');
        await options.runAgent(input);
      });
      // Keep the marker until the coordinator has persisted success or retry.
      runs.set(taskId, { conversationId, occurrenceId, attempt, done });
      await done;
    },
  });

  async function freeze(conversationIds: string[], transferId: string) {
    const manifest = storage.freeze(conversationIds, transferId, task => {
      const run = runs.get(task.id);
      return !!run && run.occurrenceId === task.occurrenceId && run.attempt === (task.occurrenceAttempt ?? 0);
    });
    const ids = conversationIds.filter(storage.blocked);
    for (const id of ids) coordinator.cancelConversation(id);
    const stopping = [...runs].filter(([, run]) => ids.includes(run.conversationId));
    await Promise.allSettled(stopping.map(([, run]) => run.done));
    for (const [key, run] of stopping) if (runs.get(key) === run) runs.delete(key);
    return manifest;
  }

  async function accept(input: unknown) {
    const manifest = readSchedules(input);
    return storage.accept(manifest, await inspectSchedules(manifest, { supportsHeartbeat: false }));
  }

  async function commit(transferId: string, ids?: string[]) {
    const batch = storage.load(transferId);
    if (!batch || batch.phase === 'frozen') throw new Error('schedule_handoff_not_accepted');
    if (ids) checkScheduleScope(batch.manifest, ids, transferId);
    if (batch.phase === 'committed') return { repairs: batch.repairs };
    const { repairs, tasks } = storage.commit(
      transferId,
      await inspectSchedules(batch.manifest, {
        supportsHeartbeat: false,
        canSchedule: options.canSchedule ?? storage.canSchedule,
      }),
    );
    for (const task of tasks) if (task.enabled && task.state === 'active') await coordinator.upsert(task);
    return { repairs };
  }

  async function stage(ids: string[], transferId: string, schedules: unknown) {
    const manifest = readSchedules(schedules);
    checkScheduleScope(manifest, ids, transferId);
    await accept(manifest);
  }

  async function activate(ids: string[], transferId: string) {
    return (await commit(transferId, ids)).repairs;
  }

  return { coordinator, freeze, accept, commit, stage, activate };
}
