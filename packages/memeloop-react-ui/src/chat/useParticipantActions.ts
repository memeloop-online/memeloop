import type { ConversationMessageListProjection } from 'memeloop';
import { useEffect, useRef, useState } from 'react';
import type { MemeLoopChatOperation } from './coreTypes.js';
import { getDisplayTruncation } from './displayBounds.js';
import { notifyMemeLoopObserver } from './observerErrors.js';
import type { MemeLoopObserverErrorHandler } from './observerErrors.js';
import type { MemeLoopMessageCopyRequest, MemeLoopParticipant, MemeLoopParticipantActionContext, MemeLoopParticipants } from './participants.js';

export interface ParticipantIdentityProps {
  variant?: 'message' | 'card';
  conversationId: string;
  message?: ConversationMessageListProjection;
  participant: MemeLoopParticipant;
  participants?: MemeLoopParticipants;
  onError?: (error: unknown, operation: MemeLoopChatOperation) => void;
  onObserverError?: MemeLoopObserverErrorHandler;
}

export function useParticipantActions({ conversationId, message, participant, participants, onError, onObserverError }: ParticipantIdentityProps) {
  const active = useRef<AbortController | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setBusy(false);
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, [conversationId, message?.messageId, participant.id]);
  const execute = (operation: MemeLoopChatOperation, callback: (context: MemeLoopParticipantActionContext) => void | Promise<void>) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return callback({ conversationId, signal: controller.signal });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          notifyMemeLoopObserver(() => onError?.(error, operation), 'participant.onError', operation, onObserverError);
        }
      })
      .finally(() => {
        if (active.current === controller) {
          active.current = undefined;
          setBusy(false);
        }
      });
  };
  const run = (action: 'onOpen' | 'uploadAvatar' | 'generateAvatar') => {
    const callback = participants?.[action];
    if (!callback) return;
    const operation = action === 'onOpen' ? 'open-participant' : action === 'uploadAvatar' ? 'upload-avatar' : 'generate-avatar';
    execute(operation, context => callback(participant, context));
  };
  const onCopy = participants?.onCopyMessageAction;
  const copy = message && onCopy
    ? (action: MemeLoopMessageCopyRequest['action']) => {
      execute(action === 'copy-conversation-link' ? 'copy-conversation' : 'copy-message', context => {
        const request: MemeLoopMessageCopyRequest = { ...context, action, messageId: message.messageId };
        if (action === 'copy-name') request.text = participant.name;
        if (action === 'copy-message' && message.content && !getDisplayTruncation(message)?.contentTruncated) request.text = message.content;
        return onCopy(request);
      });
    }
    : undefined;
  return { busy, run, copy };
}
