import { AssistantRuntimeProvider } from '@assistant-ui/react';
import { type ReactNode, useCallback, useState } from 'react';

import { normalizeMemeLoopChatError } from '../coreTypes.js';
import { notifyMemeLoopObserver } from '../observerErrors.js';
import type { MemeLoopChatOperation, WebMemeLoopChatAdapter } from '../types.js';
import { MemeLoopChatContext } from './MemeLoopChatContext.js';
import { useMemeLoopRuntime } from './useMemeLoopRuntime.js';

export interface MemeLoopRuntimeProviderProps {
  adapter: WebMemeLoopChatAdapter;
  children: ReactNode;
}

export function MemeLoopRuntimeProvider({ adapter, children }: MemeLoopRuntimeProviderProps) {
  const [operationError, setOperationError] = useState<Error | null>(null);
  const reportOperationError = useCallback((error: unknown, operation: MemeLoopChatOperation) => {
    const normalized = normalizeMemeLoopChatError(error);
    // File actions own an inline error and retry; don't leave a stale chat-wide error after success.
    if (operation !== 'open-attachment') setOperationError(normalized);
    notifyMemeLoopObserver(
      () => adapter.onError?.(normalized, operation),
      'adapter.onError',
      operation,
      adapter.onObserverError,
    );
  }, [adapter]);
  const clearOperationError = useCallback(() => {
    setOperationError(null);
  }, []);
  const { runtime, attachmentsRef, isSubmitting, sendDraft, cancelRun } = useMemeLoopRuntime(adapter, reportOperationError, clearOperationError);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <MemeLoopChatContext.Provider value={{ adapter, attachmentsRef, isSubmitting, sendDraft, cancelRun, operationError, clearOperationError, reportOperationError }}>
        {children}
      </MemeLoopChatContext.Provider>
    </AssistantRuntimeProvider>
  );
}
