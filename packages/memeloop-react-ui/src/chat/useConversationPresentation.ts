import type { ConversationMessageListProjection } from 'memeloop';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MemeLoopChatAdapter } from './coreTypes.js';
import { defaultParticipantLabels, type MemeLoopParticipant, type MemeLoopParticipantLabels, type MemeLoopParticipants, readMessageConversationSources } from './participants.js';
import { useConversationParticipantTargets } from './useConversationParticipantTargets.js';

export interface ConversationPresentationOptions {
  conversationId: string;
  title: string;
  shortName?: string;
  avatarUrl?: string;
  messages?: readonly ConversationMessageListProjection[];
  metadataClient?: {
    fetchAgent: (id: string, options?: { signal?: AbortSignal }) => Promise<{ name?: string; shortName?: string; avatarUrl?: string }>;
    subscribeToUpdates: (id: string, listener: (update: { name?: string; shortName?: string; avatarUrl?: string }) => void) => () => void;
  };
  uploadAvatar?: (conversationId: string, signal: AbortSignal) => Promise<void>;
  onCopyMessageAction?: MemeLoopParticipants['onCopyMessageAction'];
  userLabel: string;
  userId?: string;
  labels?: Partial<MemeLoopParticipantLabels>;
  avatarPrompt?: (title: string) => string;
  createId: () => string;
  openConversation: (conversationId: string, messageId?: string, signal?: AbortSignal) => Promise<void>;
  onError: (error: unknown) => void;
}

/** Shared presentation policy; hosts provide metadata, localization, picking and routing. */
export function useConversationPresentation(input: ConversationPresentationOptions): Pick<MemeLoopChatAdapter, 'participants' | 'composerDraft' | 'onOpenToolConversation'> {
  const { targets, observeConversation } = useConversationParticipantTargets();
  const [identities, setIdentities] = useState<Record<string, MemeLoopParticipant & { shortName?: string }>>({});
  const [draft, setDraft] = useState<MemeLoopChatAdapter['composerDraft']>();
  const observations = useRef(new Map<string, { controller: AbortController; release: () => void; updated: boolean }>());
  const onError = useRef(input.onError);
  onError.current = input.onError;
  const sources = (input.messages ?? []).flatMap(message => readMessageConversationSources(message));
  const key = JSON.stringify([...new Set([...targets, ...sources.map(source => source.id)])].filter(id => id !== input.conversationId).slice(0, 64));
  const client = input.metadataClient;
  useEffect(() => {
    setIdentities({});
    const active = observations.current;
    return () => {
      for (const observation of active.values()) {
        observation.controller.abort();
        observation.release();
      }
      active.clear();
    };
  }, [client]);
  useEffect(() => {
    const ids = JSON.parse(key) as string[];
    const wanted = new Set(ids);
    for (const [id, observation] of observations.current) {
      if (!wanted.has(id)) {
        observation.controller.abort();
        observation.release();
        observations.current.delete(id);
      }
    }
    setIdentities(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => wanted.has(id))));
    if (!client) return;
    for (const id of ids) {
      if (observations.current.has(id)) continue;
      const observation = { controller: new AbortController(), release: () => {}, updated: false };
      observations.current.set(id, observation);
      const apply = (value: { name?: string; shortName?: string; avatarUrl?: string }) => {
        if (observation.controller.signal.aborted) return;
        setIdentities(previous => ({
          ...previous,
          [id]: {
            ...previous[id],
            ...value,
            id,
            conversationId: id,
            name: value.shortName || previous[id]?.shortName || value.name || previous[id]?.name || id,
            editableAvatar: false,
          },
        }));
      };
      observation.release = client.subscribeToUpdates(id, update => {
        observation.updated = true;
        apply(update);
      });
      void client.fetchAgent(id, { signal: observation.controller.signal }).then(value => {
        if (!observation.updated) apply(value);
      }).catch((error: unknown) => {
        if (!observation.controller.signal.aborted) onError.current(error);
      });
    }
  }, [client, key]);
  const participants = useMemo<MemeLoopParticipants>(() => {
    const current = { id: input.conversationId, conversationId: input.conversationId, name: input.shortName || input.title, avatarUrl: input.avatarUrl, editableAvatar: true };
    const byConversationId = { ...identities, [input.conversationId]: current };
    return {
      user: { id: input.userId ?? 'local-user', name: input.userLabel, editableAvatar: false },
      agent: current,
      labels: { ...defaultParticipantLabels, ...input.labels },
      byConversationId,
      observeConversation,
      byMessageId: Object.fromEntries((input.messages ?? []).flatMap(message => {
        const references = readMessageConversationSources(message);
        return references.length ? [[message.messageId, references.map(reference => ({ ...reference, ...byConversationId[reference.id], messageId: reference.messageId }))]] : [];
      })),
      onCopyMessageAction: input.onCopyMessageAction,
      canOpen: participant => Boolean(participant.conversationId && (participant.conversationId !== input.conversationId || participant.messageId)),
      onOpen: async (participant, context) => {
        context.signal.throwIfAborted();
        if (participant.conversationId) await input.openConversation(participant.conversationId, participant.messageId, context.signal);
      },
      uploadAvatar: input.uploadAvatar
        ? async (participant, context) => {
          context.signal.throwIfAborted();
          if (participant.id === input.conversationId && context.conversationId === input.conversationId) await input.uploadAvatar!(input.conversationId, context.signal);
        }
        : undefined,
      generateAvatar: (participant, context) => {
        context.signal.throwIfAborted();
        if (participant.id !== input.conversationId || context.conversationId !== input.conversationId) return;
        setDraft({
          requestId: input.createId(),
          conversationId: input.conversationId,
          text: input.avatarPrompt?.(input.title) ?? 'Generate an avatar for this conversation, “' + input.title + '”, and set it as its avatar. Style preferences: ',
        });
      },
    };
  }, [
    input.conversationId,
    input.title,
    input.shortName,
    input.avatarUrl,
    input.userId,
    input.userLabel,
    input.labels,
    input.messages,
    input.openConversation,
    input.onCopyMessageAction,
    input.uploadAvatar,
    input.createId,
    input.avatarPrompt,
    identities,
    observeConversation,
  ]);
  return {
    participants,
    composerDraft: draft?.conversationId === input.conversationId
      ? {
        ...draft,
        onApplied: () => {
          setDraft(current => current?.requestId === draft.requestId ? undefined : current);
        },
      }
      : undefined,
    onOpenToolConversation: reference => {
      void input.openConversation(reference.conversationId, reference.messageId).catch(input.onError);
    },
  };
}
