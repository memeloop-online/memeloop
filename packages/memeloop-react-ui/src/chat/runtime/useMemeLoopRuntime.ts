import { type AppendMessage, type ThreadMessageLike, useExternalStoreRuntime } from '@assistant-ui/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ConversationMessageListProjection } from 'memeloop';
import { boundConversationMessageProjectionForDisplay } from '../displayBounds.js';
import { isIncomingConversationMessage } from '../participants.js';
import { boundedResidentMessages } from '../residentWindow.js';
import type { MemeLoopChatOperation, WebMemeLoopChatAdapter, WikiTiddlerAttachment } from '../types.js';

/** Pending attachments that the composer collects before sending. */
export interface PendingAttachments {
  file?: File;
  sendToMentionedConversations?: (text: string) => Promise<boolean>;
  wikiTiddlers: readonly WikiTiddlerAttachment[];
  clearHostAttachments?: () => void;
  restoreComposerDraft?: (text: string) => void;
}

/**
 * Maps a MemeLoop ChatMessage into assistant-ui's ThreadMessageLike shape.
 * Non-user roles are surfaced as assistant so assistant-ui can render them;
 * the original role is preserved in metadata for host-specific rendering.
 *
 * assistant-ui only allows `status` on assistant messages, so user messages
 * omit it entirely.
 */
function convertMessage(message: ConversationMessageListProjection, isStreaming: boolean): ThreadMessageLike {
  const role: 'user' | 'assistant' = message.role === 'user' && !isIncomingConversationMessage(message) ? 'user' : 'assistant';
  const base: ThreadMessageLike = {
    id: message.messageId,
    role,
    content: message.content,
    createdAt: new Date(message.timestamp),
    metadata: {
      custom: {
        memeloop: message,
      },
    },
  };

  if (role === 'user') {
    return base;
  }

  return {
    ...base,
    status: isStreaming ? { type: 'running' } : { type: 'complete', reason: 'unknown' },
  };
}

export function projectRuntimeMessageForDisplay(
  message: ConversationMessageListProjection,
): ConversationMessageListProjection {
  return boundConversationMessageProjectionForDisplay(message);
}

/**
 * Hook that builds an assistant-ui AssistantRuntime from a MemeLoopChatAdapter.
 *
 * Pending file / wiki tiddler attachments are read from a mutable ref because
 * assistant-ui's ComposerPrimitive owns the text input state but the host
 * (Desktop / Mobile) owns the attachment pickers.
 */
export function useMemeLoopRuntime(
  adapter: WebMemeLoopChatAdapter,
  reportOperationError?: (error: unknown, operation: MemeLoopChatOperation) => void,
  clearOperationError?: () => void,
) {
  const [submission, setSubmission] = useState<{ generation: object; token: object }>();
  const activeConversation = useRef({ id: adapter.conversationId });
  if (activeConversation.current.id !== adapter.conversationId) activeConversation.current = { id: adapter.conversationId };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isSubmitting = submission?.generation === activeConversation.current;
  const attachmentsReference = useRef<PendingAttachments>({
    file: undefined,
    wikiTiddlers: [],
  });

  const onNew = useCallback(
    async (message: AppendMessage) => {
      const text = message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');

      const pending = attachmentsReference.current;
      const token = {};
      const generation = activeConversation.current;
      const isCurrent = () => mounted.current && activeConversation.current === generation;
      setSubmission({ generation, token });
      try {
        clearOperationError?.();
        const delivered = await pending.sendToMentionedConversations?.(text);
        if (!delivered) {
          await adapter.sendMessage({
            text,
            file: pending.file,
            wikiTiddlers: pending.wikiTiddlers.length > 0 ? pending.wikiTiddlers : undefined,
          });
        }
      } catch (error) {
        // ExternalThread clears the composer optimistically before dispatch.
        // Restore through the mounted composer bridge and keep attachments.
        if (isCurrent()) {
          pending.restoreComposerDraft?.(text);
          reportOperationError?.(error, 'send-message');
        }
        return;
      } finally {
        if (mounted.current) setSubmission(current => current?.token === token ? undefined : current);
      }

      // Clear pending attachments after a successful send.
      if (!isCurrent()) return;
      attachmentsReference.current = {
        file: undefined,
        wikiTiddlers: [],
        restoreComposerDraft: pending.restoreComposerDraft,
      };
      if (pending.file || pending.wikiTiddlers.length > 0) pending.clearHostAttachments?.();
    },
    [adapter, clearOperationError, reportOperationError],
  );

  const onCancel = useCallback(async () => {
    try {
      clearOperationError?.();
      await adapter.cancel();
    } catch (error) {
      reportOperationError?.(error, 'cancel');
    }
  }, [adapter, clearOperationError, reportOperationError]);

  const onEdit = useMemo(() => {
    if (!adapter.editMessage) return undefined;
    return async (message: AppendMessage) => {
      const text = message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      if (!message.sourceId) return;
      try {
        clearOperationError?.();
        await adapter.editMessage!(message.sourceId, text);
      } catch (error) {
        reportOperationError?.(error, 'edit-message');
      }
    };
  }, [adapter, clearOperationError, reportOperationError]);

  const onReload = useMemo(() => {
    if (!adapter.reloadMessage) return undefined;
    return async (_parentId: string | null, config: { sourceId?: string | null }) => {
      if (!config.sourceId) return;
      try {
        clearOperationError?.();
        await adapter.reloadMessage!(config.sourceId);
      } catch (error) {
        reportOperationError?.(error, 'reload-message');
      }
    };
  }, [adapter, clearOperationError, reportOperationError]);

  const projectedMessages = useMemo(
    () =>
      (adapter.loadMoreBefore && adapter.loadMoreAfter ? adapter.messages : boundedResidentMessages(
        adapter.messages,
        adapter.residentMessageLimit,
        adapter.windowAnchorMessageId,
        adapter.residentContentByteLimit,
        adapter.residentRenderRowLimit,
      )).map(projectRuntimeMessageForDisplay),
    [
      adapter.messages,
      adapter.loadMoreAfter,
      adapter.loadMoreBefore,
      adapter.residentContentByteLimit,
      adapter.residentMessageLimit,
      adapter.residentRenderRowLimit,
      adapter.windowAnchorMessageId,
    ],
  );

  const runtime = useExternalStoreRuntime<ConversationMessageListProjection>({
    messages: projectedMessages,
    convertMessage: (message) => convertMessage(message, adapter.isMessageStreaming?.(message.messageId) ?? false),
    isRunning: adapter.isRunning || isSubmitting,
    isLoading: adapter.isLoading,
    onNew,
    onCancel,
    onEdit,
    onReload,
  });

  return { runtime, attachmentsRef: attachmentsReference, isSubmitting };
}
