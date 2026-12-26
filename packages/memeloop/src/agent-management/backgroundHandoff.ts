import { z } from 'zod';

import type { BackgroundHandoff, BackgroundTaskRecord } from './backgroundTasks.js';

const id = z.string().min(1).max(512);
const result = z.strictObject({
  ok: z.boolean(),
  summary: z.string().max(2048),
  exitCode: z.number().int().nullable().optional(),
  detailRef: id.optional(),
});
const label = z.string().max(240);
const resume = z.string().min(1).max(4096);
const task = z.strictObject({
  taskId: id,
  conversationId: id,
  ownerNodeId: id,
  revision: z.number().int().positive(),
  updatedAt: z.number().int().nonnegative(),
  kind: z.enum(['terminal', 'agent', 'join']),
  label,
  state: z.enum(['registered', 'active', 'needsRepair', 'finished', 'cancelled']),
  childConversationId: id.optional(),
  ok: z.boolean().optional(),
  exitCode: z.number().int().nullable().optional(),
  delivery: z.enum(['pending', 'accepted']).optional(),
  issue: z.string().max(512).optional(),
  requestId: z.string().max(4096).optional(),
  cancelId: id.optional(),
  afterTasks: z.array(id).max(128).optional(),
  resume: resume.optional(),
  result: result.optional(),
  restart: z.strictObject({ command: id, args: z.array(z.string().max(4096)).max(256), cwd: z.string().max(4096).optional() }).optional(),
  event: z.strictObject({
    conversationId: id,
    occurrenceId: id,
    prompt: resume,
    results: z.array(z.strictObject({ taskId: id, label, result })),
  }).optional(),
});
const manifest = z.strictObject({
  transferId: id,
  conversationId: id,
  fromNodeId: id,
  toNodeId: id,
  conversations: z.array(z.strictObject({ conversationId: id, tasks: z.array(task) })).min(1),
  schedules: z.unknown().optional(),
});

export interface BackgroundManifest extends BackgroundHandoff {
  conversations: Array<{ conversationId: string; tasks: BackgroundTaskRecord[] }>;
  schedules?: unknown;
}

/** Never trust a caller-supplied graph, serialized process handle or cross-conversation join. */
export function readBackgroundManifest(handoff: BackgroundHandoff, payload: unknown): BackgroundManifest {
  const value = manifest.parse(payload);
  if (
    value.transferId !== handoff.transferId || value.conversationId !== handoff.conversationId ||
    value.fromNodeId !== handoff.fromNodeId || value.toNodeId !== handoff.toNodeId || value.fromNodeId === value.toNodeId
  ) {
    throw new Error('background_transfer_mismatch');
  }
  const seen = new Set<string>();
  const ids = new Set<string>();
  const expected = new Set([handoff.conversationId]);
  for (const row of value.conversations) {
    if (seen.has(row.conversationId) || !expected.has(row.conversationId)) throw new Error('background_invalid_descendant');
    seen.add(row.conversationId);
    const members = new Set(row.tasks.filter(item => item.kind !== 'join').map(item => item.taskId));
    for (const item of row.tasks) {
      if (
        ids.has(item.taskId) || item.conversationId !== row.conversationId || item.ownerNodeId !== handoff.fromNodeId ||
        (item.event && item.event.conversationId !== row.conversationId) || (item.delivery === 'pending') !== Boolean(item.event) ||
        (item.state === 'active' && item.kind !== 'join') || (item.afterTasks && (item.kind !== 'join' || item.afterTasks.some(key => !members.has(key)))) ||
        (item.restart && item.kind !== 'terminal')
      ) throw new Error('background_invalid_manifest');
      ids.add(item.taskId);
      if (item.childConversationId) {
        if (item.kind !== 'agent' || seen.has(item.childConversationId)) throw new Error('background_invalid_child');
        expected.add(item.childConversationId);
      }
    }
  }
  if (seen.size !== expected.size) throw new Error('background_incomplete_manifest');
  return value;
}
