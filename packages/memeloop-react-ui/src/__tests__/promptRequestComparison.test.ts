import type { PortableLlmMessage } from 'memeloop';
import { describe, expect, it } from 'vitest';
import { comparePromptRequests } from '../agent/promptRequestComparison.js';
import { comparisonSnapshot } from './fixtures/promptComparison.js';

describe('prompt request prefix', () => {
  it('detects a schema change even if names and every message are identical', async () => {
    const snapshot = (type: string) =>
      comparisonSnapshot(type, {
        messages: [{ role: 'user', content: 'same input' }],
        tools: [{ name: 'search', inputSchema: { type: 'object', properties: { query: { type } } } }],
      });
    const result = await comparePromptRequests(snapshot('string'), snapshot('number'), new AbortController().signal);
    expect(result).toMatchObject({
      commonTools: 0,
      commonMessages: 0,
      difference: { kind: 'tool', previous: 'search', next: 'search', field: 'inputSchema' },
    });
  });

  it('reports the changed part without exposing tool input, and ignores provenance-only changes', async () => {
    const snapshot = (query: string) =>
      comparisonSnapshot(query, {
        tools: [{ name: 'search', inputSchema: {} }],
        messages: [
          { role: 'user', content: 'same input' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Searching' },
              { type: 'tool-call', toolName: 'search', toolCallId: 'call', input: { query } },
            ],
          },
        ],
      }, [{ source: query === 'secretA' ? 'conversation-message' : 'preview-input' }, { source: 'conversation-message' }]);
    const previous = snapshot('secretA');
    const next = snapshot('secretB');
    expect(previous.audit.initialPage.items[1].preview).toBe(next.audit.initialPage.items[1].preview);
    const result = await comparePromptRequests(previous, next, new AbortController().signal);
    expect(result).toMatchObject({
      commonTools: 1,
      commonMessages: 1,
      difference: { kind: 'message', next: { role: 'assistant', type: 'tool-call', toolName: 'search', source: 'conversation-message' } },
    });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(previous.controller.getAuditPage).not.toHaveBeenCalled();
    expect(next.controller.getAuditPage).not.toHaveBeenCalled();
  });

  it('compares binary attachments by value and distinguishes request settings from the input prefix', async () => {
    const snapshot = (session: string, byte: number, temperature: number) => {
      const messages: PortableLlmMessage[] = [{
        role: 'user',
        content: [{ type: 'file', mediaType: 'application/pdf', data: { type: 'bytes', bytes: Uint8Array.of(byte) } }],
      }];
      return comparisonSnapshot(session, { messages, temperature });
    };
    const previous = snapshot('last', 1, 0);
    const signal = new AbortController().signal;
    expect(await comparePromptRequests(previous, snapshot('same', 1, 1), signal)).toEqual({ commonTools: 0, commonMessages: 1, settingsChanged: true });
    expect(await comparePromptRequests(previous, snapshot('changed', 2, 0), signal)).toMatchObject({
      commonMessages: 0,
      settingsChanged: false,
      difference: { kind: 'message', next: { type: 'file' } },
    });
  });
});
