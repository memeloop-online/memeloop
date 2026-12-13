import type { ConversationTimelineEntry, ConversationTimelinePageSuccess } from 'memeloop';
import type { ConversationTimelineLabels } from './coreTypes.js';

export function timelineTurnPreview(entry: ConversationTimelineEntry): string {
  return entry.kind === 'compaction' ? entry.summaryPreview : entry.turnConclusionPreview ?? '';
}

export function timelineEntryLabel(entry: ConversationTimelineEntry, page: ConversationTimelinePageSuccess, labels: ConversationTimelineLabels): string {
  if (entry.kind === 'compaction') return labels.compacted(entry.compactedMessageCount);
  if (entry.turnIndex !== undefined && labels.turn) return labels.turn(entry.turnIndex + 1, page.totalTurns);
  return labels.message(entry.entryIndex + 1, page.totalEntries, entry.role);
}

export function timelineTurnMarkers(entries: readonly ConversationTimelineEntry[]): ConversationTimelineEntry[] {
  const turns = new Map<string, ConversationTimelineEntry>();
  for (const entry of entries) {
    if (entry.kind === 'message' && (entry.messageId === entry.turnId || !turns.has(entry.turnId))) turns.set(entry.turnId, entry);
  }
  return entries.filter(entry => entry.kind === 'compaction' || turns.get(entry.turnId) === entry);
}
