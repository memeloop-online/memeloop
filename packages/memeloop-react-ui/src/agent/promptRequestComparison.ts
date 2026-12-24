import {
  decodePromptPreviewAuditRequest,
  MAX_PROMPT_PREVIEW_AUDIT_DETAIL_CHUNK_BYTES,
  MAX_PROMPT_PREVIEW_AUDIT_PAGE_BYTES,
  type PortableLlmMessage,
  type PromptPreviewAuditEntrySource,
  type PromptPreviewController,
  type PromptPreviewPreparedExecution,
} from 'memeloop';

export interface PromptAuditSnapshot {
  audit: PromptPreviewPreparedExecution;
  controller: Pick<PromptPreviewController, 'getAuditPage' | 'getAuditDetail'>;
}

type MessagePart = Exclude<PortableLlmMessage['content'], string>[number];

interface MessageHint {
  role: PortableLlmMessage['role'];
  type: MessagePart['type'];
  toolName?: string;
  source?: PromptPreviewAuditEntrySource;
  caption?: string;
}

export interface PromptRequestComparison {
  commonTools: number;
  commonMessages: number;
  settingsChanged: boolean;
  difference?:
    | { kind: 'tool'; previous?: string; next?: string; field?: 'name' | 'description' | 'inputSchema' }
    | { kind: 'message'; previous?: MessageHint; next?: MessageHint };
}

// Same ceiling as the host's exact-request codec. Enforce it before concatenation.
const MAX_REQUEST_BYTES = 64 * 1_024 * 1_024;

async function readRequest({ audit, controller }: PromptAuditSnapshot, signal: AbortSignal) {
  const chunks: Uint8Array[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let length = 0;
  do {
    signal.throwIfAborted();
    const chunk = await controller.getAuditDetail({
      sessionId: audit.sessionId,
      expectedRevision: audit.revision,
      target: { kind: 'request' },
      maxBytes: MAX_PROMPT_PREVIEW_AUDIT_DETAIL_CHUNK_BYTES,
      ...(cursor === undefined ? {} : { cursor }),
    }, { signal });
    signal.throwIfAborted();
    length += chunk.canonicalUtf8.byteLength;
    cursor = chunk.nextCursor;
    if (
      chunk.sessionId !== audit.sessionId || chunk.revision !== audit.revision || chunk.target.kind !== 'request' ||
      !chunk.canonicalUtf8.byteLength || length > MAX_REQUEST_BYTES || chunk.complete !== (cursor === undefined) ||
      (cursor !== undefined && seen.has(cursor))
    ) throw new Error('Invalid audit continuation');
    if (cursor !== undefined) seen.add(cursor);
    chunks.push(chunk.canonicalUtf8);
  } while (cursor !== undefined);

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  chunks.length = 0;
  const request = decodePromptPreviewAuditRequest(bytes);
  if (request.messages.length !== audit.initialPage.totalEntries) throw new Error('Mismatched audit');
  return request;
}

// The codec returns plain JSON and Uint8Array file data. Never stringify byte
// arrays or treat truncated previews, message IDs or byte lengths as equality.
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((byte, index) => byte === b[index]);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function commonPrefix(previous: readonly unknown[], next: readonly unknown[]): number {
  let count = 0;
  while (count < previous.length && count < next.length && sameValue(previous[count], next[count])) count++;
  return count;
}

async function messageHint(
  snapshot: PromptAuditSnapshot,
  entryIndex: number,
  message: PortableLlmMessage | undefined,
  partIndex: number,
  signal: AbortSignal,
): Promise<MessageHint | undefined> {
  if (!message) return undefined;
  const { audit, controller } = snapshot;
  let entry = audit.initialPage.items.find(item => item.entryIndex === entryIndex);
  if (!entry) {
    const page = await controller.getAuditPage({
      sessionId: audit.sessionId,
      expectedRevision: audit.revision,
      mode: 'around',
      entryIndex,
      limit: 1,
      maxBytes: MAX_PROMPT_PREVIEW_AUDIT_PAGE_BYTES,
    }, { signal });
    signal.throwIfAborted();
    entry = page.items.find(item => item.entryIndex === entryIndex);
  }
  const part = typeof message.content === 'string' ? undefined : message.content[partIndex] ?? message.content.at(-1);
  const node = entry?.promptPath?.at(-1);
  return {
    role: message.role,
    type: part?.type ?? 'text',
    toolName: part && 'toolName' in part ? part.toolName : undefined,
    source: entry?.source,
    caption: node?.caption ?? node?.id,
  };
}

/** Compare the logical input prefix, not a provider's serialization or cache usage. */
export async function comparePromptRequests(previous: PromptAuditSnapshot, next: PromptAuditSnapshot, signal: AbortSignal): Promise<PromptRequestComparison> {
  // The request is the only detail target containing tools. Read each side
  // once, sequentially so the two encoded buffers need not coexist.
  const { tools: aTools = [], messages: aMessages, ...aSettings } = await readRequest(previous, signal);
  const { tools: bTools = [], messages: bMessages, ...bSettings } = await readRequest(next, signal);
  const commonTools = commonPrefix(aTools, bTools);
  const settingsChanged = !sameValue(aSettings, bSettings);
  if (commonTools < Math.max(aTools.length, bTools.length)) {
    const before = aTools[commonTools];
    const after = bTools[commonTools];
    const field = before && after
      ? (['name', 'description', 'inputSchema'] as const).find(key => !sameValue(before[key], after[key]))
      : undefined;
    return {
      commonTools,
      commonMessages: 0,
      settingsChanged,
      difference: { kind: 'tool', previous: before?.name, next: after?.name, field },
    };
  }
  const commonMessages = commonPrefix(aMessages, bMessages);
  const a = aMessages[commonMessages];
  const b = bMessages[commonMessages];
  if (!a && !b) return { commonTools, commonMessages, settingsChanged };
  const partIndex = Array.isArray(a?.content) && Array.isArray(b?.content) ? commonPrefix(a.content, b.content) : 0;
  const [before, after] = await Promise.all([
    messageHint(previous, commonMessages, a, partIndex, signal),
    messageHint(next, commonMessages, b, partIndex, signal),
  ]);
  return { commonTools, commonMessages, settingsChanged, difference: { kind: 'message', previous: before, next: after } };
}
