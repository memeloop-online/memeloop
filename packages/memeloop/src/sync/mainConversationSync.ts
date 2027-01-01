import { assertCanonicalConversationEvent, type ConversationEvent, type ConversationMetadataPatchFields, normalizeCanonicalConversationEvent } from '../conversation/events.js';
import { erasedConversationEvent } from '../conversation/lifecycle.js';
import { projectChatMessageParts } from '../conversation/parts.js';
import type { FullAgentStorage } from '../storage/ports.js';
import type { ChatSyncStorage } from './chatSyncEngine.js';

/** Preserve the origin's contiguous sequence, even for a local-only step. */
export function mainConversationEvent(event: ConversationEvent): ConversationEvent {
  const { eventId, conversationId, originNodeId, originSequence, lamportClock, timestamp } = event;
  const base = { eventId, conversationId, originNodeId, originSequence, lamportClock, timestamp };
  if (event.kind === 'tombstone') return event;
  if (event.kind === 'metadataPatch') {
    // Validate before projecting: never acknowledge a malformed patch as an omitted event.
    const normalized = normalizeCanonicalConversationEvent(event);
    if (normalized.kind !== 'metadataPatch') throw new Error('invalid metadata patch');
    const source = normalized.patch;
    if (source.lifecycle) return event;
    const patch: ConversationMetadataPatchFields = {};
    for (const key of ['title', 'shortName', 'executionPeerId', 'definitionId'] as const) {
      if (source[key] !== undefined) patch[key] = source[key];
    }
    if (source.disabledTools !== undefined) patch.disabledTools = [...source.disabledTools];
    if (source.folder !== undefined) patch.folder = source.folder && { ...source.folder };
    if (source.wiki !== undefined) patch.wiki = source.wiki && { ...source.wiki };
    if (source.resources !== undefined) patch.resources = source.resources;
    if (source.isUserInitiated === true) patch.isUserInitiated = true;
    if (Object.keys(patch).length) return { ...base, kind: 'metadataPatch', patch };
  }
  if (event.kind === 'message') {
    const { messageId, turnId, role, hidden, contentType } = event.message;
    if (!hidden && (role === 'user' || role === 'assistant')) {
      const parts = event.message.parts.filter(part => part.type === 'text' || part.type === 'attachment');
      const { content, attachments } = projectChatMessageParts(parts);
      if (content || attachments) {
        return {
          ...base,
          kind: 'message',
          message: { messageId, turnId, role, parts, content, ...(attachments && { attachments }), ...(contentType && { contentType }) },
        };
      }
    }
  }
  return { ...base, kind: 'omitted' };
}

/** Lookup one frontier page in bulk, using the host's main-chat list predicate. */
async function mainIds(storage: FullAgentStorage, ids: string[], signal?: AbortSignal) {
  const main = new Set<string>();
  while (ids.length) {
    const page = await storage.listConversationsPage({
      query: { conversationIds: ids, isUserInitiated: true, scope: 'sync' },
      limit: Math.min(100, ids.length),
      maxBytes: 1024 * 1024,
    }, { signal });
    if (page.reset) throw new Error('sync_directory_changed');
    for (const row of page.items) main.add(row.conversationId);
    if (page.total === page.items.length) break;
    // Title lengths may make the byte budget smaller than the requested page.
    const remaining = ids.filter(id => !main.has(id));
    if (remaining.length === ids.length) throw new Error('sync_directory_page_stalled');
    ids = remaining;
  }
  return main;
}

/** Both ends of a paired sync use the same view, including when forwarding another origin. */
export function mainConversationSyncStorage(storage: FullAgentStorage): ChatSyncStorage {
  return {
    attachmentSync: 'references-only',
    async getEventVersionFrontierPage(options) {
      let after = options.after;
      do {
        const page = await storage.getEventVersionFrontierPage({ ...options, after });
        const ids = [...new Set(page.items.map(row => row.conversationId))];
        const main = await mainIds(storage, ids, options.signal);
        const items = page.items.filter(row => main.has(row.conversationId));
        after = page.nextCursor;
        if (items.length) {
          const { conversationId, originNodeId } = items[items.length - 1];
          return { items, ...(after && { nextCursor: { conversationId, originNodeId } }) };
        }
      } while (after);
      return { items: [] };
    },
    getEventVersionFrontiersForKeys: (keys, options) => storage.getEventVersionFrontiersForKeys(keys, options),
    async getConversationEventPage(id, options) {
      if (!(await mainIds(storage, [id], options.signal)).has(id)) throw new Error('sync_main_conversation_required');
      const page = await storage.getConversationEventPage(id, options);
      return { ...page, items: page.items.map(mainConversationEvent) };
    },
    async insertEventsIfAbsent(events) {
      if (events.some(event => event.kind === 'metadataPatch' && event.patch.isUserInitiated === false)) throw new Error('sync_main_conversation_required');
      const erased = new Set<string>();
      for (const id of new Set(events.map(event => event.conversationId))) {
        const meta = await storage.getConversationMeta(id);
        if (meta?.isUserInitiated === false) throw new Error('sync_main_conversation_required');
        if (meta?.lifecycle?.state === 'purged') erased.add(id);
      }
      await storage.insertEventsIfAbsent(events.map(event => {
        if (!erased.has(event.conversationId)) return mainConversationEvent(event);
        if (event.kind === 'metadataPatch') assertCanonicalConversationEvent(event);
        return erasedConversationEvent(event);
      }));
    },
    getAttachment: async () => null,
    conversationReferencesAttachment: async () => false,
  };
}
