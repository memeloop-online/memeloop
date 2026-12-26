import type { BackgroundTaskView } from 'memeloop';
import type { BackgroundTaskFilter, BackgroundTaskLabels } from './backgroundTaskLabels.js';

export interface BackgroundTaskPage {
  items: BackgroundTaskView[];
  nextCursor?: string;
}

export interface BackgroundTaskViewerClient {
  listBackgroundTasks(conversationId: string, options: { cursor?: string; limit: number }): Promise<BackgroundTaskPage>;
  cancelBackgroundTask(conversationId: string, taskId: string, revision: number): Promise<BackgroundTaskView>;
  readCachedTasks?(conversationId: string): Promise<{ items: BackgroundTaskView[]; syncedAt: number } | undefined>;
}

export interface BackgroundTaskViewerProps {
  client: BackgroundTaskViewerClient;
  conversationId: string;
  locale?: string;
  source?: string;
  onOpenChild?: (conversationId: string, title: string) => Promise<void>;
}

export const taskFilters: BackgroundTaskFilter[] = ['all', 'running', 'waiting', 'repair', 'ended'];

export function taskTime(timestamp: number, locale?: string): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '—';
  try {
    return date.toLocaleString(locale?.replaceAll('_', '-'));
  } catch {
    return date.toLocaleString();
  }
}

function taskGroup(task: BackgroundTaskView): BackgroundTaskFilter {
  switch (task.state) {
    case 'active':
      return task.kind === 'join' ? 'waiting' : 'running';
    case 'registered':
    case 'stopping':
      return 'waiting';
    case 'needsRepair':
      return 'repair';
    case 'finished':
    case 'cancelled':
      return 'ended';
  }
}

// Some hosts use a resource identifier as the default label or in an issue.
function visibleText(text: string | undefined, task: BackgroundTaskView): string {
  let result = text?.trim() ?? '';
  for (const id of [task.taskId, task.conversationId, task.childConversationId, task.ownerNodeId]) {
    if (!id) continue;
    if (result === id) return '';
    if (id.length >= 4) result = result.replaceAll(id, '…');
  }
  return result;
}

export function presentBackgroundTask(task: BackgroundTaskView, labels: BackgroundTaskLabels, locale?: string) {
  const group = taskGroup(task);
  const kind = labels.kind[task.kind];
  // RPC replaces private prompts with the exact kind. Command labels are never redacted this way.
  const redacted = (task.kind === 'join' || task.kind === 'agent') && task.label === task.kind;
  // Unlike ordinary completed joins, the SDK's recovery notice has a delivery but no outcome.
  const recovery = task.kind === 'join' && task.label === 'Recovery required' && task.state === 'finished' &&
    task.delivery !== undefined && task.ok === undefined;
  const title = recovery ? labels.state.needsRepair : redacted ? kind : visibleText(task.label, task) || kind;
  const state = task.kind === 'join' && task.state === 'active' ? labels.waiting : labels.state[task.state];
  const outcome = task.state === 'finished' && task.ok !== undefined ? (task.ok ? labels.success : labels.failure) : undefined;
  const status = [state, outcome].filter(Boolean).join(' · ');
  const withdraw = task.state === 'finished' && task.delivery === 'pending';
  const details = [
    `${labels.updated} ${taskTime(task.updatedAt, locale)}`,
    typeof task.exitCode === 'number' ? `${labels.exit}: ${task.exitCode}` : undefined,
    task.delivery === 'pending' ? labels.pending : task.delivery === 'accepted' ? labels.accepted : undefined,
    task.issue === 'previous_result_unknown' || task.issue === 'restart_unavailable' ? labels[task.issue] : visibleText(task.issue, task),
  ].filter((text): text is string => Boolean(text));
  return {
    task,
    title,
    kind,
    group,
    status,
    details,
    canCancel: withdraw || task.state === 'registered' || task.state === 'active' || task.state === 'needsRepair',
    cancelLabel: withdraw ? labels.withdraw : task.kind === 'join' ? labels.revoke : labels.cancel,
    confirmation: withdraw ? labels.confirmWithdraw : task.kind === 'join' ? labels.confirmRevoke : labels.confirmStop,
    warning: task.state === 'needsRepair' || (task.state === 'finished' && task.ok === false),
  };
}
