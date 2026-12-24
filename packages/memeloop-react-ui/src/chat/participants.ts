import type { ConversationMessageListProjection } from 'memeloop';

/** Host-owned identity. avatarUrl may be a web URL or a native file/content URI. */
export interface MemeLoopParticipant {
  id: string;
  name: string;
  avatarUrl?: string;
  /** Source conversation, also used for stable identicon identity and routing. */
  conversationId?: string;
  /** Source message anchor when this identity represents an inbox delivery. */
  messageId?: string;
  editableAvatar?: boolean;
}

export interface MemeLoopParticipantActionContext {
  conversationId: string;
  signal: AbortSignal;
}

/** The displayed row, never the source participant's inbox anchor. */
export interface MemeLoopMessageCopyRequest extends MemeLoopParticipantActionContext {
  action: 'copy-conversation-link' | 'copy-message-link' | 'copy-message' | 'copy-name';
  messageId: string;
  /** Visible participant name for copy-name. For copy-message only, read by both IDs when absent. */
  text?: string;
}

export interface MemeLoopParticipantLabels {
  user: string;
  agent: string;
  openProfile: (name: string) => string;
  avatarActions: (name: string) => string;
  uploadAvatar: string;
  generateAvatar: string;
  copyConversationLink?: string;
  copyMessageLink?: string;
  copyMessage?: string;
  copyName?: string;
}

export const defaultParticipantLabels: MemeLoopParticipantLabels = {
  user: 'You',
  agent: 'Assistant',
  openProfile: (name) => 'Open ' + name,
  avatarActions: (name) => 'Change avatar for ' + name,
  uploadAvatar: 'Upload avatar',
  generateAvatar: 'Generate avatar',
  copyConversationLink: 'Copy deep link to current conversation',
  copyMessageLink: 'Copy deep link to this message',
  copyMessage: 'Copy this message',
  copyName: 'Copy name',
};

/** Callbacks own routing, picking/generation and persistence; refresh this value after a successful change.
 * Observe context.signal before committing asynchronous results to host state. Cancellation is a no-op.
 */
export interface MemeLoopParticipants {
  user?: MemeLoopParticipant;
  agent?: MemeLoopParticipant;
  /** Live identities shared by message senders and visible tool targets. */
  byConversationId?: Readonly<Record<string, MemeLoopParticipant>>;
  /** Retain one bounded live identity observation while a target is visible. */
  observeConversation?: (conversationId: string) => () => void;
  byMessageId?: Readonly<Record<string, MemeLoopParticipant | readonly MemeLoopParticipant[]>>;
  labels?: Partial<MemeLoopParticipantLabels>;
  /** A shared navigation handler may not have a destination for every sender. */
  canOpen?: (participant: MemeLoopParticipant) => boolean;
  onOpen?: (participant: MemeLoopParticipant, context: MemeLoopParticipantActionContext) => void | Promise<void>;
  /** The host owns link formatting, full-text reads and clipboard access. */
  onCopyMessageAction?: (request: MemeLoopMessageCopyRequest) => void | Promise<void>;
  uploadAvatar?: (participant: MemeLoopParticipant, context: MemeLoopParticipantActionContext) => void | Promise<void>;
  generateAvatar?: (participant: MemeLoopParticipant, context: MemeLoopParticipantActionContext) => void | Promise<void>;
}

export function resolveMessageParticipants(
  message: Pick<ConversationMessageListProjection, 'messageId' | 'role'> & Partial<Pick<ConversationMessageListProjection, 'conversationId' | 'metadata'>>,
  participants?: MemeLoopParticipants,
  fallback?: Partial<Pick<MemeLoopParticipantLabels, 'user' | 'agent'>>,
): readonly MemeLoopParticipant[] {
  const role = message.role === 'user' ? 'user' : 'agent';
  const override = participants?.byMessageId?.[message.messageId];
  if (Array.isArray(override)) {
    if (override.length) return override as readonly MemeLoopParticipant[];
  } else if (override) return [override as MemeLoopParticipant];
  const sources = readMessageConversationSources(message);
  if (sources.length) return sources.map(source => ({ ...source, ...participants?.byConversationId?.[source.id], messageId: source.messageId }));
  const identity = participants?.[role];
  return [{
    ...identity,
    id: identity?.id ?? role + ':' + (message.conversationId ?? ''),
    conversationId: identity?.conversationId ?? message.conversationId,
    name: identity?.name.trim() || participants?.labels?.[role] || fallback?.[role] || defaultParticipantLabels[role],
  }];
}

export function resolveMessageParticipant(
  message: Parameters<typeof resolveMessageParticipants>[0],
  participants?: MemeLoopParticipants,
  fallback?: Partial<Pick<MemeLoopParticipantLabels, 'user' | 'agent'>>,
): MemeLoopParticipant {
  return resolveMessageParticipants(message, participants, fallback)[0];
}

/** Inbox model turns use the user role, but their visible sender is another conversation. */
export function isIncomingConversationMessage(
  message: Pick<ConversationMessageListProjection, 'role'> & Partial<Pick<ConversationMessageListProjection, 'conversationId' | 'metadata'>>,
): boolean {
  const inbox = message.metadata?.conversationInbox;
  return Boolean(
    inbox && typeof inbox === 'object' && 'references' in inbox && Array.isArray(inbox.references) &&
      inbox.references.some((reference: unknown) =>
        reference && typeof reference === 'object' && 'sourceConversationId' in reference && typeof reference.sourceConversationId === 'string' &&
        reference.sourceConversationId.length > 0 && reference.sourceConversationId !== message.conversationId
      ),
  );
}

/** Canonical inbox deliveries store anchors inside references[].messages[]. */
export function readMessageConversationSources(message: { metadata?: ConversationMessageListProjection['metadata'] }): readonly MemeLoopParticipant[] {
  const references = message.metadata?.conversationInbox;
  if (references && typeof references === 'object' && 'references' in references && Array.isArray(references.references)) {
    const sources = new Map<string, MemeLoopParticipant>();
    for (const reference of references.references as unknown[]) {
      if (!reference || typeof reference !== 'object' || !('sourceConversationId' in reference) || typeof reference.sourceConversationId !== 'string') continue;
      const id = reference.sourceConversationId;
      sources.set(id, {
        id,
        conversationId: id,
        ...inboxMessageAnchor(reference),
        name: 'sourceTitle' in reference && typeof reference.sourceTitle === 'string' && reference.sourceTitle.trim() ? reference.sourceTitle : id,
      });
    }
    if (sources.size) return [...sources.values()];
  }
  return [];
}

function inboxMessageAnchor(reference: object): { messageId?: string } {
  if ('messages' in reference && Array.isArray(reference.messages)) {
    const first: unknown = reference.messages.find((item: unknown) => item && typeof item === 'object' && 'messageId' in item && typeof item.messageId === 'string');
    if (first) return { messageId: (first as { messageId: string }).messageId };
  }
  return 'messageId' in reference && typeof reference.messageId === 'string' ? { messageId: reference.messageId } : {};
}
