import React from 'react';
import type { MemeLoopParticipants } from '../participants.js';
import type { ParticipantIdentityProps } from '../useParticipantActions.js';
import { ParticipantIdentity } from './ParticipantIdentity.js';
import { useToolConversationParticipant } from './useToolConversationParticipant.js';
import type { ToolConversationReference, ToolWorkNavigation } from './workDisclosureModel.js';

export function ToolConversationIdentity(
  { reference, participants, onOpenToolConversation, ...props }: ToolWorkNavigation & Pick<ParticipantIdentityProps, 'onError' | 'onObserverError'> & {
    reference: ToolConversationReference;
    participants?: MemeLoopParticipants;
  },
) {
  const identity = useToolConversationParticipant(reference, participants, onOpenToolConversation);
  return <ParticipantIdentity variant='card' {...props} {...identity} conversationId={reference.conversationId} />;
}
