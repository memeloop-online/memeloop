import { type ConversationMessageListProjection, type ConversationToolActivity, readConversationToolActivity } from 'memeloop';
import { messageNeedsVisibleAttachmentHydration } from '../visibleAttachmentHydration.js';

export type WorkRow = { message: ConversationMessageListProjection; index: number };
export type ToolConversationReference = NonNullable<ConversationToolActivity['conversationRef']>;
export type ToolWorkNavigation = Pick<import('../coreTypes.js').MemeLoopChatAdapter, 'onOpenToolConversation'>;

export type ToolEntry = {
  key: string;
  name?: string;
  call?: { row: WorkRow; activity: ConversationToolActivity; index: number };
  results: { row: WorkRow; activity?: ConversationToolActivity }[];
  children?: ToolEntry[];
  /** A real parent identity whose call row is outside the resident window. */
  unloadedCallId?: string;
};
export type WorkNode =
  | { kind: 'message'; key: string; row: WorkRow }
  | { kind: 'tool'; key: string; entry: ToolEntry }
  | { kind: 'tools' | 'work'; key: string; steps: number; partial?: true; children: WorkNode[] };

export function isToolResult(message: ConversationMessageListProjection): boolean {
  return message.role === 'tool' || message.metadata?.originalRole === 'tool' ||
    readConversationToolActivity(message.metadata?.toolActivity).some(item => item.kind === 'result');
}

export function isToolMessage(message: ConversationMessageListProjection): boolean {
  return isToolResult(message) || readConversationToolActivity(message.metadata?.toolActivity).length > 0 ||
    (message.metadata?.displayTruncation as { omittedFields?: string[] } | undefined)?.omittedFields?.includes('toolCalls') === true;
}

export function needsReply(message: ConversationMessageListProjection): boolean {
  return message.metadata?.askQuestionAnswered !== true &&
    message.presentations?.some(item => item.toolName === 'ask-question' && !item.truncated) === true;
}

function messageNode(row: WorkRow): WorkNode {
  return { kind: 'message', key: row.message.messageId, row };
}

function callKey(row: WorkRow, callId: string): string {
  return `call:${row.message.conversationId}:${row.message.turnId}:${callId}`;
}

function toolGroupKey(row: WorkRow, boundary = 'tail'): string {
  return `tools:${row.message.conversationId}:${row.message.turnId}:${boundary}`;
}

type InlineTool = (entry: ToolEntry) => boolean;

function groupTools(rows: readonly WorkRow[], inline: InlineTool, completedTurn?: WorkRow): WorkNode[] {
  const activityByRow = new Map(rows.map(row => [row, readConversationToolActivity(row.message.metadata?.toolActivity)]));
  const entriesByRow = new Map<WorkRow, ToolEntry[]>();
  const byCallId = new Map<string, ToolEntry>();
  const allEntries: ToolEntry[] = [];
  const add = (row: WorkRow, entry: ToolEntry) => {
    entriesByRow.set(row, [...(entriesByRow.get(row) ?? []), entry]);
    allEntries.push(entry);
  };
  // Pair against the whole resident turn, including intervening commentary.
  // No history outside this bounded page is loaded to reconstruct a call.
  for (const row of rows) {
    const calls = activityByRow.get(row)!.filter(item => item.kind === 'call');
    for (const [index, activity] of calls.entries()) {
      const entry: ToolEntry = {
        key: activity.callId ? callKey(row, activity.callId) : `${row.message.messageId}:${index}`,
        name: activity.name,
        call: { row, activity, index },
        results: [],
      };
      add(row, entry);
      if (activity.callId && !byCallId.has(activity.callId)) byCallId.set(activity.callId, entry);
    }
  }
  for (const row of rows) {
    if (!isToolResult(row.message)) continue;
    const results = activityByRow.get(row)!.filter(item => item.kind === 'result');
    for (const result of results.length ? results : [undefined]) {
      const name = result?.name ?? row.message.presentations?.[0]?.toolName ??
        (typeof row.message.metadata?.toolId === 'string' ? row.message.metadata.toolId : undefined);
      const exact = result?.callId ? byCallId.get(result.callId) : undefined;
      const entry = exact ?? allEntries.find(candidate =>
        candidate.call && candidate.name === name &&
        (!candidate.call.activity.callId || !result?.callId) && candidate.results.length === 0
      );
      if (entry) entry.results.push({ row, activity: result });
      else {
        const entry: ToolEntry = {
          key: result?.callId ? callKey(row, result.callId) : row.message.messageId,
          name,
          results: [{ row, activity: result }],
        };
        add(row, entry);
        if (result?.callId) byCallId.set(result.callId, entry);
      }
    }
  }
  // Keep result-only children at their chronological position in a clipped page.
  allEntries.sort((a, b) => (a.call?.row.index ?? a.results[0]?.row.index ?? 0) - (b.call?.row.index ?? b.results[0]?.row.index ?? 0));
  const nested = new Set<ToolEntry>();
  for (const entry of allEntries) {
    const parentId = toolParentCallId(entry);
    if (!parentId) continue;
    let parent = byCallId.get(parentId);
    if (!parent) {
      const row = entry.call?.row ?? entry.results[0]?.row;
      if (!row) continue;
      parent = { key: callKey(row, parentId), unloadedCallId: parentId, results: [] };
      add(row, parent);
      byCallId.set(parentId, parent);
    }
    if (parent === entry) continue;
    // Invalid/cyclic ancestry stays at the root instead of disappearing.
    const ancestors = new Set<ToolEntry>([entry]);
    let ancestor: ToolEntry | undefined = parent;
    while (ancestor && !ancestors.has(ancestor)) {
      ancestors.add(ancestor);
      const id: string | undefined = toolParentCallId(ancestor);
      ancestor = id ? byCallId.get(id) : undefined;
    }
    if (ancestor) continue;
    if (!parent.call) parent.unloadedCallId = parentId;
    (parent.children ??= []).push(entry);
    nested.add(entry);
  }
  // Pair once, then decide whether this turn can be hidden as a unit. Inline
  // results split ordinary tool runs without exposing every other call.
  const inlineRoots = new Set(allEntries.filter(entry => !nested.has(entry) && inline(entry)));
  // A submitted file may precede the tool result in the same turn. Keep the
  // assistant's delivery visible and only collapse adjacent tool calls.
  const hasDelivery = rows.some(({ message }) => message.role === 'assistant' && !isToolMessage(message) && messageNeedsVisibleAttachmentHydration(message));
  const collapseRuns = !completedTurn || inlineRoots.size > 0 || hasDelivery;
  const nodes: WorkNode[] = [];
  let pending: ToolEntry[] = [];
  const flush = (boundary = 'tail') => {
    const children = pending.map(entry => ({ kind: 'tool', key: entry.key, entry } as const));
    if (collapseRuns && pending.length > 1) {
      const firstRow = pending[0].call?.row ?? pending[0].results[0]?.row;
      nodes.push({ kind: 'tools', key: firstRow ? toolGroupKey(firstRow, boundary) : `tools:${pending[0].key}`, steps: pending.length, children });
    } else nodes.push(...children);
    pending = [];
  };
  const lastToolRowIndex = rows.reduce((last, row, index) => isToolMessage(row.message) ? index : last, -1);
  for (const [rowIndex, row] of rows.entries()) {
    const { message } = row;
    if (!isToolMessage(message) || (!isToolResult(message) && (message.content.trim() || message.reasoning))) {
      flush(rowIndex < lastToolRowIndex ? message.messageId : 'tail');
      nodes.push(messageNode(row));
    }
    for (const entry of entriesByRow.get(row) ?? []) {
      if (nested.has(entry)) continue;
      if (inlineRoots.has(entry)) {
        flush(entry.key);
        nodes.push({ kind: 'tool', key: entry.key, entry });
      } else pending.push(entry);
    }
    if (isToolMessage(message) && !isToolResult(message) && !entriesByRow.has(row) && !message.content.trim() && !message.reasoning) {
      pending.push({ key: message.messageId, results: [] });
    }
  }
  flush();
  if (completedTurn && !collapseRuns && !(nodes.length === 1 && nodes[0].kind === 'tool')) {
    return [{
      kind: 'work',
      key: nodes.every(child => child.kind === 'tool') ? toolGroupKey(completedTurn) : `work:${completedTurn.message.messageId}`,
      steps: nodes.length,
      children: nodes,
    }];
  }
  return nodes;
}

export function toolNeedsReply(entry: ToolEntry): boolean {
  return entry.results.some(({ row }) => needsReply(row.message)) || entry.children?.some(toolNeedsReply) === true;
}

export function toolConversationReferences(entry: ToolEntry): ToolConversationReference[] {
  const references = new Map<string, ToolConversationReference>();
  for (const activity of [entry.call?.activity, ...entry.results.map(result => result.activity)]) {
    const reference = activity?.conversationRef;
    if (reference) references.set(JSON.stringify([reference.conversationId, reference.messageId]), reference);
  }
  return [...references.values()];
}

export function workGroupLabel(
  node: Extract<WorkNode, { kind: 'tools' | 'work' }>,
  toolCount: (count: number) => string,
  workCount: (count: number) => string,
  loadedToolCount: (count: number) => string,
): string {
  if (node.partial) return loadedToolCount(node.steps);
  return (node.kind === 'tools' || node.children.every(child => child.kind === 'tool') ? toolCount : workCount)(node.steps);
}

export function buildWorkDisclosure(
  rows: readonly WorkRow[],
  options: { isRunning: boolean; hasMoreBefore?: boolean; hasMoreAfter: boolean; inlineTool?: InlineTool },
): WorkNode[] {
  const nodes: WorkNode[] = [];
  const inline = options.inlineTool ?? toolNeedsReply;
  let start = 0;
  while (start < rows.length) {
    let end = start + 1;
    while (end < rows.length && rows[end].message.turnId === rows[start].message.turnId && rows[end].message.role !== 'user') end += 1;
    const turn = rows.slice(start, end);
    const complete = turn[0].message.role === 'user' &&
      (end < rows.length || (!options.hasMoreAfter && !options.isRunning));
    let lastStep = turn.length - 1;
    while (lastStep >= 0) {
      const { message } = turn[lastStep];
      if (isToolMessage(message) || (message.role === 'agent' && typeof message.metadata?.workflowInput === 'string')) break;
      lastStep -= 1;
    }
    const process = turn.slice(1, lastStep + 1);
    if (complete && lastStep > 0 && !process.some(({ message }) => message.role === 'error')) {
      nodes.push(messageNode(turn[0]));
      nodes.push(...groupTools(process, inline, turn[0]));
      nodes.push(...groupTools(turn.slice(lastStep + 1), inline));
    } else nodes.push(...groupTools(turn, inline));
    start = end;
  }
  const first = nodes[0];
  const last = nodes.at(-1);
  if (options.hasMoreBefore && first?.kind === 'tools') first.partial = true;
  if (options.hasMoreAfter && last?.kind === 'tools') last.partial = true;
  return nodes;
}

export function toolContainsMessage(entry: ToolEntry, messageId: string): boolean {
  return entry.call?.row.message.messageId === messageId || entry.results.some(({ row }) => row.message.messageId === messageId) ||
    entry.children?.some(child => toolContainsMessage(child, messageId)) === true;
}

function toolParentCallId(entry: ToolEntry): string | undefined {
  return entry.call?.activity.parentCallId ?? entry.results.find(result => result.activity?.parentCallId)?.activity?.parentCallId;
}
