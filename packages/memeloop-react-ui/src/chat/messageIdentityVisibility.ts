import type { ConversationMessageListProjection } from 'memeloop';
import { getDisplayTruncation } from './displayBounds.js';

/** Text-protocol tool prefixes can arrive before structured tool activity. Only defer live text. */
export function hasVisibleMessageBody(message: ConversationMessageListProjection, isStreaming = false): boolean {
  if (message.role !== 'assistant') return true;
  if (message.presentations?.some(item => !item.truncated)) return true;
  const truncation = getDisplayTruncation(message);
  if (truncation?.contentTruncated || truncation?.omittedFields.includes('attachments')) return true;
  if (message.metadata?.file || (Array.isArray(message.metadata?.wikiTiddlers) && message.metadata.wikiTiddlers.length > 0)) return true;
  let text = message.content.trim();
  if (!text) return false;
  if (!isStreaming) return true;
  // Consume complete leading tool blocks, leaving any actual prose visible.
  text = text.replace(/^(?:\s*<(tool_use|function_call)\s[^>]*>[\s\S]*?<\/\1>)+\s*/i, '').trim();
  if (!text) return false;
  const lower = text.toLowerCase();
  if (['<tool_use', '<function_call'].some(prefix => prefix.startsWith(lower))) return false;
  return !/^<(tool_use|function_call)(?:\s|>)/i.test(text);
}
