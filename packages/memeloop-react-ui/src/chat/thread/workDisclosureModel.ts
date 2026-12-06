import { type ConversationMessageListProjection, type ConversationToolActivity, readConversationToolActivity } from 'memeloop';

export type WorkRow = { message: ConversationMessageListProjection; index: number };
export type ToolEntry = {
  key: string;
  name?: string;
  call?: { row: WorkRow; activity: ConversationToolActivity; index: number };
  results: { row: WorkRow; activity?: ConversationToolActivity }[];
};
export type WorkNode =
  | { kind: 'message'; key: string; row: WorkRow }
  | { kind: 'tool'; key: string; entry: ToolEntry }
  | { kind: 'tools' | 'work'; key: string; steps: number; children: WorkNode[] };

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

function groupTools(rows: readonly WorkRow[], collapseRuns = true): WorkNode[] {
  const nodes: WorkNode[] = [];
  let entries: ToolEntry[] = [];
  const byCallId = new Map<string, ToolEntry>();
  const flush = () => {
    const children = entries.map(entry => ({ kind: 'tool', key: entry.key, entry } as const));
    if (collapseRuns && entries.length > 1 && !entries.some(entry => entry.results.some(({ row }) => needsReply(row.message)))) {
      nodes.push({ kind: 'tools', key: `tools:${entries[0].key}`, steps: entries.length, children });
    } else nodes.push(...children);
    entries = [];
    byCallId.clear();
  };

  for (const row of rows) {
    const { message } = row;
    const activity = readConversationToolActivity(message.metadata?.toolActivity);
    const calls = activity.filter(item => item.kind === 'call');
    if (!isToolMessage(message)) {
      flush();
      nodes.push(messageNode(row));
      continue;
    }
    if (!isToolResult(message) && (message.content.trim() || message.reasoning)) {
      flush();
      nodes.push(messageNode(row));
    }
    for (const [index, item] of calls.entries()) {
      const entry = { key: `${message.messageId}:${index}`, name: item.name, call: { row, activity: item, index }, results: [] };
      entries.push(entry);
      if (item.callId) byCallId.set(item.callId, entry);
    }
    const results = activity.filter(item => item.kind === 'result');
    if (isToolResult(message)) {
      const [result] = results;
      const name = result?.name ?? message.presentations?.[0]?.toolName ??
        (typeof message.metadata?.toolId === 'string' ? message.metadata.toolId : undefined);
      const matched = result?.callId ? byCallId.get(result.callId) : undefined;
      const entry = matched ?? entries.find(candidate =>
        candidate.call && candidate.name === name &&
        (!candidate.call.activity.callId || !result?.callId) && candidate.results.length === 0
      );
      if (entry) entry.results.push({ row, activity: result });
      else entries.push({ key: message.messageId, name, results: [{ row, activity: result }] });
    } else if (!calls.length && !message.content.trim() && !message.reasoning) {
      entries.push({ key: message.messageId, results: [] });
    }
  }
  flush();
  return nodes;
}

export function containsOnlyTools(node: Extract<WorkNode, { kind: 'tools' | 'work' }>): boolean {
  return node.children.every(child => child.kind === 'tool');
}

export function buildWorkDisclosure(
  rows: readonly WorkRow[],
  options: { isRunning: boolean; hasMoreAfter: boolean },
): WorkNode[] {
  const nodes: WorkNode[] = [];
  let start = 0;
  while (start < rows.length) {
    let end = start + 1;
    while (end < rows.length && rows[end].message.turnId === rows[start].message.turnId && rows[end].message.role !== 'user') end += 1;
    const turn = rows.slice(start, end);
    const complete = turn[0].message.role === 'user' &&
      (end < rows.length || (!options.hasMoreAfter && !options.isRunning));
    let lastTool = turn.length - 1;
    while (lastTool >= 0 && !isToolMessage(turn[lastTool].message)) lastTool -= 1;
    const process = turn.slice(1, lastTool + 1);
    if (complete && lastTool > 0 && !process.some(({ message }) => message.role === 'error' || needsReply(message))) {
      const children = groupTools(process, false);
      nodes.push(messageNode(turn[0]));
      if (children.length === 1 && children[0].kind === 'tool') nodes.push(children[0]);
      else nodes.push({ kind: 'work', key: `work:${turn[0].message.messageId}`, steps: children.length, children });
      nodes.push(...groupTools(turn.slice(lastTool + 1)));
    } else nodes.push(...groupTools(turn));
    start = end;
  }
  return nodes;
}
