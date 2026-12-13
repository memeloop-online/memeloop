import { expect, it } from 'vitest';
import { createMessageDetailTextProjection, MESSAGE_DETAIL_PAGE_MAX_BYTES, readMessageDetailTextPage } from '../messageDetail.js';
import type { ChatMessage } from '../types.js';

it('streams UTF-8 detail fragments within the complete serialized page budget', async () => {
  const text = ('🙂漢字\n\u0000"\\').repeat(10000);
  const bytes = new TextEncoder().encode(text);
  const reads: number[] = [];
  const source = {
    length: bytes.byteLength,
    read: async (offset: number, count: number) => {
      reads.push(count);
      return bytes.slice(offset, offset + count);
    },
  };
  let cursor: string | undefined;
  let restored = '';
  do {
    const page = await readMessageDetailTextPage([source], 'test-scope', { cursor, maxBytes: 256 * 1024 });
    expect(new TextEncoder().encode(JSON.stringify(page)).byteLength).toBeLessThanOrEqual(MESSAGE_DETAIL_PAGE_MAX_BYTES);
    expect(page.text).not.toContain('�');
    restored += page.text;
    cursor = page.nextCursor;
  } while (cursor);
  expect(restored).toBe(text);
  expect(Math.max(...reads)).toBeLessThanOrEqual(MESSAGE_DETAIL_PAGE_MAX_BYTES);
  await expect(readMessageDetailTextPage([source], 'another-source', { cursor: 'message-detail:v2:test-scope:0:1', maxBytes: 4096 })).rejects.toThrow('does not match');
});

it('projects fields and argument formatting once without mixing sibling calls', () => {
  const message = {
    content: 'answer',
    parts: [
      { type: 'tool-call', toolCallId: 'a', toolName: 'first', arguments: { command: 'echo 🙂' } },
      { type: 'tool-result', toolCallId: 'b', toolName: 'second', parameters: { query: '漢字' }, result: 'result' },
    ],
  } as ChatMessage;
  const projection = createMessageDetailTextProjection(message);
  const read = (span: { offset: number; length: number }) => new TextDecoder().decode(projection.bytes.slice(span.offset, span.offset + span.length));
  expect(read(projection.index.content)).toBe('answer');
  expect(read(projection.index.tools[0])).toBe('command: echo 🙂');
  expect(read(projection.index.tools[1])).toBe('query: 漢字');
});
