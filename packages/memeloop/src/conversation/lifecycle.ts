import type { ConversationEvent, ConversationEventDraft } from './events.js';

export interface ConversationLifecycle {
  state: 'active' | 'trash' | 'purged';
  at: number;
}

export function isConversationLifecycle(value: unknown): value is ConversationLifecycle {
  return typeof value === 'object' && value !== null && 'state' in value && 'at' in value &&
    (value.state === 'active' || value.state === 'trash' || value.state === 'purged') &&
    typeof value.at === 'number' && Number.isSafeInteger(value.at) && value.at >= 0 && Object.keys(value).length === 2;
}

export function conversationLifecycleChange(
  conversation: { conversationId: string; lifecycle?: ConversationLifecycle },
  state: ConversationLifecycle['state'],
  originNodeId: string,
  eventId: string,
  timestamp = Date.now(),
): ConversationEventDraft {
  const previous = conversation.lifecycle?.state ?? 'active';
  if (previous !== (state === 'trash' ? 'active' : 'trash')) throw new Error('conversation_state_changed');
  return {
    kind: 'metadataPatch',
    conversationId: conversation.conversationId,
    originNodeId,
    eventId,
    timestamp,
    patch: { lifecycle: { state, at: timestamp } },
  };
}

/** Sequence coordinates survive erasure so a reconnecting peer can still advance its frontier. */
export function erasedConversationEvent(event: ConversationEvent): ConversationEvent {
  if (event.kind === 'metadataPatch' && event.patch.lifecycle?.state === 'purged') return event;
  const { conversationId, eventId, lamportClock, originNodeId, originSequence, timestamp } = event;
  return { conversationId, eventId, kind: 'omitted', lamportClock, originNodeId, originSequence, timestamp };
}

export function lifecycleConversationIds(events: readonly ConversationEvent[]): string[] {
  return [...new Set(events.flatMap(event => event.kind === 'metadataPatch' && event.patch.lifecycle ? [event.conversationId] : []))];
}

/** Shared by the three SQLite hosts. Keep the indexed coordinates and canonical JSON key order. */
export function eraseEventPayloadsSql(turnColumn: 'turnId' | 'targetTurnId'): string {
  return `UPDATE conversation_events SET kind = 'omitted', ${turnColumn} = NULL,
    eventJson = json_object('conversationId', conversationId, 'eventId', eventId, 'kind', 'omitted',
      'lamportClock', lamportClock, 'originNodeId', originNodeId, 'originSequence', originSequence, 'timestamp', timestamp)
    WHERE conversationId = ? AND kind <> 'omitted' AND json_extract(eventJson, '$.patch.lifecycle.state') IS NOT 'purged'`;
}
