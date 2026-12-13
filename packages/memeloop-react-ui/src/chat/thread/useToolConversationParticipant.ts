import { useEffect } from 'react';
import type { MemeLoopParticipants } from '../participants.js';
import type { ToolConversationReference, ToolWorkNavigation } from './workDisclosureModel.js';

export function useToolConversationParticipant(reference: ToolConversationReference, participants?: MemeLoopParticipants, navigate?: ToolWorkNavigation['onOpenToolConversation']) {
  const observe = participants?.observeConversation;
  useEffect(() => observe?.(reference.conversationId), [observe, reference.conversationId]);
  const live = participants?.byConversationId?.[reference.conversationId];
  const participant = {
    ...live,
    id: reference.conversationId,
    conversationId: reference.conversationId,
    messageId: reference.messageId,
    name: live?.name || reference.title || reference.conversationId,
  };
  return {
    participant,
    participants: navigate
      ? {
        ...participants,
        onOpen: () => {
          navigate(reference);
        },
      }
      : participants,
  };
}
