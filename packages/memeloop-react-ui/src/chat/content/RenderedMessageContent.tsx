import type { ConversationMessageListProjection } from 'memeloop';
import React, { useContext } from 'react';
import { getDisplayTruncation } from '../displayBounds.js';
import { isIncomingConversationMessage } from '../participants.js';
import { MarkdownMessage } from './MarkdownMessage.js';
import { MessageContent } from './MessageContent.js';
import { MessageHtmlFrame } from './MessageHtmlFrame.js';
import { MessageLinkContext, type MessageLinks } from './messageLinks.js';
import { useWikiTextPreview, type WikiTextRenderer } from './useWikiTextPreview.js';

export type MessageRenderFormat = 'wikitext' | 'markdown';

export interface RenderedMessageContentProps {
  message: ConversationMessageListProjection;
  /** Visual ownership; model history may retain user for incoming conversation messages. */
  isUser?: boolean;
  isStreaming?: boolean;
  preferredFormat?: MessageRenderFormat;
  /** Keep stable during streaming; replace when the target Wiki or rendering context changes. */
  renderHtml?: WikiTextRenderer;
  /** Increment on Wiki changes. Omit to disable reuse across message remounts. */
  wikiRevision?: number;
  onInternalLink?: (title: string) => void;
  links?: MessageLinks;
  onRenderError?: (error: unknown) => void;
  messageLabels?: import('./MessageContent.js').MessageContentProps['labels'];
  labels?: { document: string };
}

function declaredFormat(contentType: string | undefined): MessageRenderFormat | 'html' | undefined {
  if (contentType === 'text/html') return 'html';
  if (contentType === 'text/vnd.tiddlywiki') return 'wikitext';
  if (contentType === 'text/markdown') return 'markdown';
}

export function RenderedMessageContent(
  {
    message,
    isUser = message.role === 'user' && !isIncomingConversationMessage(message),
    isStreaming = false,
    preferredFormat = 'markdown',
    renderHtml,
    wikiRevision,
    onInternalLink,
    links: linkOverride,
    onRenderError,
    messageLabels,
    labels = { document: 'Rendered message' },
  }: RenderedMessageContentProps,
) {
  const contextLinks = useContext(MessageLinkContext);
  const links = linkOverride ?? contextLinks;
  const truncation = getDisplayTruncation(message);
  const useMessagePresentation = message.role === 'tool' || message.role === 'error' || (message.presentations?.length ?? 0) > 0 ||
    truncation?.contentTruncated === true;
  if (useMessagePresentation) return <MessageContent message={message} labels={messageLabels} />;
  const format = declaredFormat(message.contentType) ?? preferredFormat;
  if (format === 'markdown') return <MarkdownMessage text={message.content} streaming={isStreaming} links={links} />;
  const frameProps = { isUser, title: labels.document, onInternalLink, onRenderError, links };
  if (format === 'html') return <MessageHtmlFrame html={message.content} {...frameProps} />;
  const messageKey = JSON.stringify([message.originNodeId, message.conversationId, message.messageId]);
  return (
    <WikiTextMessage
      key={messageKey}
      messageKey={messageKey}
      text={message.content}
      streaming={isStreaming}
      render={renderHtml}
      revision={wikiRevision}
      frame={frameProps}
      source={<MessageContent message={message} labels={messageLabels} />}
    />
  );
}

function WikiTextMessage({ messageKey, text, streaming, render, revision, frame, source }: {
  messageKey: string;
  text: string;
  streaming: boolean;
  render: WikiTextRenderer | undefined;
  revision: number | undefined;
  frame: Omit<React.ComponentProps<typeof MessageHtmlFrame>, 'html'>;
  source: React.ReactNode;
}) {
  const preview = useWikiTextPreview(render, text, streaming, revision, frame.onRenderError, messageKey);
  return (
    <>
      {preview && <MessageHtmlFrame html={preview.html} appendFrom={preview.appendFrom} hidden={preview.stale} {...frame} />}
      {(!preview || preview.stale) && source}
    </>
  );
}
