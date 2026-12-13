import { formatToolArguments } from 'memeloop/conversation';
export { formatToolArguments } from 'memeloop/conversation';

export function formatToolArgumentPreview(serialized: string | undefined): string {
  if (serialized === undefined) return '';
  try {
    return formatToolArguments(JSON.parse(serialized));
  } catch {
    return serialized;
  }
}

/** Preserve partial pages verbatim; format complete structured results for reading. */
export function formatToolResultDetail(text: string): string {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    return text;
  }
}
