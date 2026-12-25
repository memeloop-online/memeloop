import type { AttachmentReference } from 'memeloop';
import React, { useEffect, useRef, useState } from 'react';
import type { MemeLoopChatOperation } from './coreTypes.js';
import { type MemeLoopObserverErrorHandler, notifyMemeLoopObserver } from './observerErrors.js';
import type { MemeLoopAttachmentOpener, MemeLoopVisibleAttachmentHydrationResult } from './visibleAttachmentHydration.js';

export interface AttachmentActionLabels {
  openAttachment?: string;
  openingAttachment?: string;
  retryAttachment?: string;
  attachmentOpenFailed?: string;
}

interface AttachmentFilesProps {
  hydration: MemeLoopVisibleAttachmentHydrationResult;
  openAttachment?: MemeLoopAttachmentOpener;
  labels: AttachmentActionLabels;
  onOperationError?: (error: unknown, operation: MemeLoopChatOperation) => void;
  onObserverError?: MemeLoopObserverErrorHandler;
  children: (row: {
    filename: string;
    size: string;
    action: string;
    pending: boolean;
    failure?: string;
    open?: () => void;
  }) => React.ReactNode;
}

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = Math.min(3, Math.floor(Math.log2(bytes) / 10));
  return `${Number((bytes / 1024 ** unit).toFixed(1))} ${['B', 'KiB', 'MiB', 'GiB'][unit]}`;
}

/** A file is never a URI, HTML fragment or media source. Only its host can open it. */
function AttachmentFile({ reference, hydration, openAttachment, onOperationError, onObserverError, labels, children }: AttachmentFilesProps & { reference: AttachmentReference }) {
  const [state, setState] = useState<'idle' | 'pending' | 'failed'>('idle');
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => {
    active.current?.abort();
    active.current = undefined;
  }, []);

  const open = async () => {
    if (!openAttachment || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState('pending');
    try {
      await openAttachment({ identity: hydration.identity, revision: hydration.revision, reference, signal: controller.signal });
      if (!controller.signal.aborted) setState('idle');
    } catch (error) {
      if (controller.signal.aborted) return;
      setState('failed');
      notifyMemeLoopObserver(() => onOperationError?.(error, 'open-attachment'), 'message.onOperationError', 'open-attachment', onObserverError);
    } finally {
      if (active.current === controller) active.current = undefined;
    }
  };
  return children({
    filename: reference.filename,
    size: fileSize(reference.size),
    action: state === 'pending'
      ? labels.openingAttachment ?? 'Downloading…'
      : state === 'failed'
      ? labels.retryAttachment ?? 'Retry'
      : labels.openAttachment ?? 'Open or save',
    pending: state === 'pending',
    failure: state === 'failed' ? labels.attachmentOpenFailed ?? 'Could not open or save the attachment.' : undefined,
    open: openAttachment ? () => void open() : undefined,
  });
}

export function AttachmentFiles(props: AttachmentFilesProps) {
  return (
    <>
      {props.hydration.files?.map(reference => <AttachmentFile key={`${props.hydration.revision}:${reference.contentHash}`} {...props} reference={reference} />)}
    </>
  );
}
