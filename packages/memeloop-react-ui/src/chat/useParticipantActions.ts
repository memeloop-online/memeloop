import { useEffect, useRef, useState } from 'react';
import type { MemeLoopChatOperation } from './coreTypes.js';
import { notifyMemeLoopObserver } from './observerErrors.js';
import type { MemeLoopObserverErrorHandler } from './observerErrors.js';
import type { MemeLoopParticipant, MemeLoopParticipants } from './participants.js';

export interface ParticipantIdentityProps {
  variant?: 'message' | 'card';
  conversationId: string;
  participant: MemeLoopParticipant;
  participants?: MemeLoopParticipants;
  onError?: (error: unknown, operation: MemeLoopChatOperation) => void;
  onObserverError?: MemeLoopObserverErrorHandler;
}

export function useParticipantActions({ conversationId, participant, participants, onError, onObserverError }: ParticipantIdentityProps) {
  const active = useRef<AbortController | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setBusy(false);
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, [conversationId, participant.id]);
  const run = (action: 'onOpen' | 'uploadAvatar' | 'generateAvatar') => {
    const callback = participants?.[action];
    if (!callback || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    const operation = action === 'onOpen' ? 'open-participant' : action === 'uploadAvatar' ? 'upload-avatar' : 'generate-avatar';
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return callback(participant, { conversationId, signal: controller.signal });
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
  return { busy, run };
}
