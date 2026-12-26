import { z } from 'zod';
import { previewScheduledTaskCron, withinActiveHours } from './ScheduledTaskExecutionCoordinator.js';
import type { ScheduledTask } from './types.js';

// Shared wire contract. Hosts never accept arbitrary database columns from a peer.
const id = z.string().min(1).max(512);
const count = z.number().int().nonnegative();
const text = z.string().optional();
const scheduled = z.strictObject({
  id,
  agentInstanceId: id,
  agentDefinitionId: id,
  name: z.string(),
  schedule: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('at'), wakeAtISO: z.string() }),
    z.strictObject({ kind: z.literal('cron'), expression: z.string(), timezone: text }),
  ]),
  payload: z.strictObject({ message: text }).optional(),
  activeHoursStart: text,
  activeHoursEnd: text,
  enabled: z.boolean(),
  createdBy: text,
  state: z.enum(['active', 'paused', 'completed', 'cancelled', 'archived']),
  executionNodeId: id,
  executionNodeLabel: text,
  originNodeId: id,
  updatedAt: text,
  nextRunAt: text,
  lastRunAt: text,
  lastRunStatus: z.enum(['succeeded', 'failed']).optional(),
  lastError: text,
  lastFailureAt: text,
  consecutiveFailures: count.optional(),
  nextRetryAt: text,
  runCount: count.optional(),
  maxRuns: count.optional(),
  deleteAfterRun: z.boolean().optional(),
  executionRevision: count.optional(),
  occurrenceId: text,
  occurrenceScheduledFor: text,
  occurrenceAttempt: count.optional(),
});
const heartbeat = z.strictObject({
  conversationId: id,
  agentDefinitionId: id,
  nextRunAt: z.string(),
  config: z.strictObject({
    enabled: z.boolean(),
    intervalSeconds: z.number(),
    message: z.string(),
    activeHoursStart: text,
    activeHoursEnd: text,
  }),
});
const manifest = z.strictObject({
  version: z.literal(1),
  transferId: id,
  fromNodeId: id,
  generation: count.positive(),
  conversationIds: z.array(id).min(1),
  tasks: z.array(scheduled),
  heartbeats: z.array(heartbeat),
  interrupted: z.array(id),
});

export type ScheduleManifest = z.infer<typeof manifest>;
export type ScheduleRepair = { taskId: string; label: string; result: { ok: false; summary: string } };
export type ScheduleHeartbeat = ScheduleManifest['heartbeats'][number];

export function checkScheduleScope(value: ScheduleManifest, ids: string[], transferId: string) {
  const scope = new Set(ids);
  if (
    value.transferId !== transferId || scope.size !== ids.length || value.conversationIds.length !== ids.length ||
    value.conversationIds.some(item => !scope.delete(item))
  ) throw new Error('schedule_handoff_scope_mismatch');
}

export function readSchedules(input: unknown): ScheduleManifest {
  const value = manifest.parse(input);
  const scope = new Set(value.conversationIds);
  const seen = new Set<string>();
  if (scope.size !== value.conversationIds.length) throw new Error('schedule_handoff_duplicate_conversation');
  for (const task of value.tasks) {
    if (
      !scope.has(task.agentInstanceId) || task.executionNodeId !== value.fromNodeId ||
      seen.has(task.id) || task.id.startsWith('__heartbeat:')
    ) throw new Error('schedule_handoff_invalid_task');
    seen.add(task.id);
  }
  for (const beat of value.heartbeats) {
    const key = `__heartbeat:${beat.conversationId}`;
    if (!scope.has(beat.conversationId) || seen.has(key)) throw new Error('schedule_handoff_invalid_heartbeat');
    seen.add(key);
  }
  if (value.interrupted.some(key => !seen.has(key))) throw new Error('schedule_handoff_invalid_interruption');
  return value;
}

export function scheduleIssue(task: ScheduledTask, interrupted: string[]): string | undefined {
  if (!task.enabled || task.state !== 'active') return;
  if (interrupted.includes(task.id)) return 'Scheduled turn interrupted; verify its result before resuming this occurrence.';
  try {
    if (!!task.activeHoursStart !== !!task.activeHoursEnd) throw new Error();
    withinActiveHours(task, new Date());
    const times = [task.nextRunAt, task.nextRetryAt, task.occurrenceScheduledFor];
    if (task.schedule.kind === 'at') times.push(task.schedule.wakeAtISO);
    else if (!previewScheduledTaskCron(task.schedule.expression, { timezone: task.schedule.timezone, count: 1 }).length) throw new Error();
    for (const time of times) if (time !== undefined && new Date(time).toISOString() !== time) throw new Error();
  } catch {
    return 'Invalid schedule, timezone or occurrence time on this executor.';
  }
  return undefined;
}

function heartbeatIssue(beat: ScheduleHeartbeat, interrupted: boolean, supported: boolean) {
  if (interrupted) return 'Heartbeat interrupted; verify the previous turn before resuming.';
  try {
    const { config } = beat;
    if (
      config.intervalSeconds <= 0 || !Number.isFinite(new Date(Date.now() + config.intervalSeconds * 1000).getTime()) ||
      !!config.activeHoursStart !== !!config.activeHoursEnd || new Date(beat.nextRunAt).toISOString() !== beat.nextRunAt
    ) throw new Error();
    withinActiveHours(config, new Date());
  } catch {
    return 'Invalid heartbeat interval, active hours or next occurrence.';
  }
  if (!supported) return `Definition heartbeat unavailable on this executor (interval ${beat.config.intervalSeconds}s, next ${beat.nextRunAt}).`;
  return undefined;
}

/** Staging checks portable facts only. Revalidate local capabilities after
 * the conversation and its assistant have been installed, before activation. */
export async function inspectSchedules(manifest: ScheduleManifest, options: {
  supportsHeartbeat: boolean;
  canSchedule?: (conversationId: string, definitionId: string) => Promise<boolean>;
}): Promise<ScheduleRepair[]> {
  const repairs: ScheduleRepair[] = [];
  const unavailable = 'Scheduled conversation or assistant definition unavailable on this executor.';
  const inspect = async (id: string, definition: string, taskId: string, label: string, issue?: string) => {
    if (!issue && options.canSchedule && !await options.canSchedule(id, definition)) issue = unavailable;
    if (issue) repairs.push({ taskId, label: label.slice(0, 240), result: { ok: false, summary: issue } });
  };
  for (const task of manifest.tasks) {
    if (task.enabled && task.state === 'active') {
      await inspect(task.agentInstanceId, task.agentDefinitionId, task.id, task.name, scheduleIssue(task, manifest.interrupted));
    }
  }
  for (const beat of manifest.heartbeats) {
    if (!beat.config.enabled) continue;
    const key = `__heartbeat:${beat.conversationId}`;
    const issue = heartbeatIssue(beat, manifest.interrupted.includes(key), options.supportsHeartbeat);
    await inspect(beat.conversationId, beat.agentDefinitionId, key, 'Heartbeat', issue);
  }
  return repairs;
}
