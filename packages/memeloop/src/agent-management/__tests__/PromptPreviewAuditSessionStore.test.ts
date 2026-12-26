import { describe, expect, it } from 'vitest';

import { canonicalJsonBytes } from '../../encoding/canonicalJson.js';
import type { PortableLlmMessage, PortableLlmRequest } from '../../llm/request.js';
import { createPromptInspectionHost } from '../promptInspectionHost.js';
import { assertPromptPreviewAuditDetailChunk, assertPromptPreviewAuditPage, PromptPreviewAuditError } from '../PromptPreviewAudit.js';
import { decodePromptPreviewAuditRequest, LatestModelRequests, PromptPreviewAuditSessionStore } from '../PromptPreviewAuditSessionStore.js';

function ids() {
  let next = 0;
  return {
    createSessionId: () => `session.${++next}`,
    createRevision: () => `revision.${next}`,
  };
}

function request(messages: PortableLlmMessage[], signal?: AbortSignal): PortableLlmRequest {
  return {
    providerId: 'provider',
    logicalModelId: 'logical-model',
    wireModelId: 'wire-model',
    apiMode: 'responses',
    messages,
    tools: [{
      name: 'search',
      description: 'search safely',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    }],
    toolChoice: 'auto',
    providerOptions: { provider: { reasoningEffort: 'high' } },
    stream: true,
    ...(signal === undefined ? {} : { signal }),
  };
}

function longMessages(count: number): PortableLlmMessage[] {
  return Array.from({ length: count }, (_, index): PortableLlmMessage =>
    index === 0
      ? { role: 'system', content: 'System rules' }
      : {
        role: index % 2 === 0 ? 'assistant' : 'user',
        content: `message ${index} ${'界'.repeat(80)}`,
      });
}

describe('PromptPreviewAuditSessionStore', () => {
  it('bounds inline metadata for a tight page without changing the retained entry or the request', () => {
    const store = new PromptPreviewAuditSessionStore(ids());
    const message = { role: 'system' as const, content: '界'.repeat(512) };
    const inlineSources = Array.from({ length: 4 }, (_, index) => ({
      id: String(index),
      caption: 'x'.repeat(420),
      depth: 1,
      fieldPaths: ['toolPolicy', 'options', String(index)],
    }));
    const session = store.createSession({
      request: request([message]),
      provenance: [{ source: 'prompt', promptPath: [{ id: 'root', caption: 'x'.repeat(500) }], inlineSources, omittedInlineSources: 2 }],
    });
    const handle = { mode: 'around' as const, sessionId: session.sessionId, expectedRevision: session.revision, limit: 1, entryIndex: 0 };
    expect(session.initialPage.items[0].inlineSources).toEqual(inlineSources);
    const small = store.getPage({ ...handle, maxBytes: 4_096 });
    expect(small.items[0]).not.toHaveProperty('inlineSources');
    expect(small.items[0].omittedInlineSources).toBe(6);
    expect(store.getPage({ ...handle, maxBytes: 8_192 }).items[0]).toEqual(session.initialPage.items[0]);
    expect(store.getExactRequest(session.sessionId, session.revision).messages).toEqual([message]);
  });

  it('rejects orphaned, malformed or oversized inline metadata on received audit pages', () => {
    const store = new PromptPreviewAuditSessionStore(ids());
    const { initialPage } = store.createSession({ request: request(longMessages(1)), provenance: [{ source: 'prompt', promptPath: [{ id: 'root' }] }] });
    const child = { id: 'one', depth: 1 };
    for (
      const inlineSources of [
        [{ ...child, depth: 2 }],
        [child, { ...child, depth: 3 }],
        [{ ...child, text: 'leaked' }],
        Array(33).fill(child),
        [{ ...child, id: '界'.repeat(700) }],
      ]
    ) {
      expect(() => {
        assertPromptPreviewAuditPage({ ...initialPage, items: [{ ...initialPage.items[0], inlineSources }] });
      }).toThrow('invalid_response');
    }
  });

  it('inspects the exact dispatched input without resolving a live profile and invalidates handles on close', async () => {
    const recent = new LatestModelRequests();
    const host = createPromptInspectionHost({
      createId: ids().createSessionId,
      recent,
      prepareExecutionModelRequest() {
        throw new Error('unexpected recompile');
      },
    });
    const input = { conversationId: 'a', source: 'last-request' as const, requestId: 'previous-1' };
    await expect(host.prepare(input)).rejects.toThrow('last_request_unavailable');
    recent.capture({ conversationId: 'a', request: request([{ role: 'user', content: 'Original' }]), provenance: [{ source: 'prompt' }] });
    const session = await host.prepare(input);
    expect(session.initialPage.items[0].preview).toBe('Original');
    expect(host.getSessionConversationId(session.sessionId, session.revision)).toBe('a');
    await expect(host.prepare({ ...input, conversationId: 'other' })).rejects.toThrow('last_request_unavailable');
    await expect(host.prepare({ ...input, inputText: 'draft' })).rejects.toThrow('request_invalid');
    host.clear('a');
    expect(() => host.getSessionConversationId(session.sessionId, session.revision)).toThrow('session_missing');
  });

  it('captures only the last dispatch per conversation with detached provenance and bounded retention', () => {
    const recent = new LatestModelRequests(2);
    const provenance = [{ source: 'prompt' as const, promptPath: [{ id: 'wiki', caption: 'Original' }] }];
    const sent = request([{ role: 'user', content: 'Original' }], new AbortController().signal);
    for (const conversationId of ['a', 'b', 'a', 'c']) recent.capture({ conversationId, request: sent, provenance });
    sent.messages[0].content = 'Edited';
    provenance[0].promptPath[0].caption = 'Renamed';
    expect(recent.get('b')).toBeUndefined();
    const captured = recent.get('a')!;
    expect(captured.request.signal).toBeUndefined();
    const audit = new PromptPreviewAuditSessionStore(ids());
    const session = audit.createSession(captured);
    expect(session.initialPage.items[0].promptPath).toEqual([{ id: 'wiki', caption: 'Original' }]);
    expect(audit.getExactRequest(session.sessionId, session.revision).messages[0].content).toEqual('Original');
    recent.clear('a');
    expect(recent.get('a')).toBeUndefined();
    expect(recent.get('c')).toBeDefined();
    recent.clear();
    expect(recent.get('c')).toBeUndefined();
  });

  it('returns a sampled <=50-entry initial page with prompt/compaction markers and recent tail', () => {
    const store = new PromptPreviewAuditSessionStore(ids());
    const messages = longMessages(200);
    const sources = messages.map((_message, index) =>
      index === 0
        ? 'system' as const
        : index === 3
        ? 'prompt' as const
        : index === 70 || index === 120
        ? 'context-compaction-summary' as const
        : 'conversation-message' as const
    );

    const prepared = store.createSession({ request: request(messages), sources });

    expect(prepared).not.toHaveProperty('messages');
    expect(prepared).not.toHaveProperty('modelRequest');
    expect(prepared.contextStats).toEqual({ messageCount: 200, compactionSummaryCount: 2 });
    expect(prepared.initialPage.items).toHaveLength(50);
    expect(prepared.initialPage.sampled).toBe(true);
    expect(prepared.initialPage.items.map(item => item.source)).toEqual(expect.arrayContaining([
      'system',
      'prompt',
      'context-compaction-summary',
    ]));
    expect(prepared.initialPage.items.at(-1)?.entryIndex).toBe(199);
    expect(canonicalJsonBytes(prepared).byteLength).toBeLessThanOrEqual(256 * 1_024);
  });

  it('walks every hidden entry by opaque before cursors without count or byte-limit gaps', () => {
    const store = new PromptPreviewAuditSessionStore(ids());
    const prepared = store.createSession({ request: request(longMessages(173)) });
    const seen = new Set(prepared.initialPage.items.map(item => item.entryIndex));
    let cursor = prepared.initialPage.previousCursor;

    while (cursor !== undefined) {
      const page = store.getPage({
        mode: 'before',
        sessionId: prepared.sessionId,
        expectedRevision: prepared.revision,
        cursor,
        limit: 7,
        maxBytes: 4_096,
      });
      assertPromptPreviewAuditPage(page, { maxBytes: 4_096, maxEntries: 7 });
      for (const item of page.items) seen.add(item.entryIndex);
      cursor = page.previousCursor;
    }

    expect([...seen].sort((left, right) => left - right)).toEqual(
      Array.from({ length: 173 }, (_, index) => index),
    );
    const around = store.getPage({
      mode: 'around',
      sessionId: prepared.sessionId,
      expectedRevision: prepared.revision,
      entryIndex: 86,
      limit: 11,
      maxBytes: 4_096,
    });
    expect(around.items.some(item => item.entryIndex === 86)).toBe(true);
  });

  it('reassembles exact Unicode, tools, provider options, and Uint8Array files from bounded UTF-8 chunks', () => {
    const controller = new AbortController();
    const exact = request([
      { role: 'system', content: '规则：保留 🧠 Unicode' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '请分析附件 🌏' },
          {
            type: 'file',
            mediaType: 'application/octet-stream',
            filename: 'sample.bin',
            data: { type: 'bytes', bytes: new Uint8Array([0, 1, 2, 127, 128, 255]) },
          },
        ],
      },
    ], controller.signal);
    const store = new PromptPreviewAuditSessionStore(ids());
    const prepared = store.createSession({ request: exact });
    const chunks: Uint8Array[] = [];
    let cursor: string | undefined;

    do {
      const detailRequest = {
        sessionId: prepared.sessionId,
        expectedRevision: prepared.revision,
        target: { kind: 'request' as const },
        ...(cursor === undefined ? {} : { cursor }),
        maxBytes: 31,
      };
      const chunk = store.getDetail(detailRequest);
      assertPromptPreviewAuditDetailChunk(chunk, detailRequest);
      expect(chunk.canonicalUtf8.byteLength).toBeLessThanOrEqual(31);
      expect(() => new TextDecoder('utf-8', { fatal: true }).decode(chunk.canonicalUtf8)).not.toThrow();
      chunks.push(chunk.canonicalUtf8);
      cursor = chunk.nextCursor;
    } while (cursor !== undefined);

    const reconstructed = decodePromptPreviewAuditRequest(concatenate(chunks));
    const expected = { ...exact };
    delete expected.signal;
    expect(reconstructed).toEqual(expected);
    const localSignal = new AbortController().signal;
    expect(store.getExactRequest(prepared.sessionId, prepared.revision, localSignal)).toEqual({
      ...expected,
      signal: localSignal,
    });
  });

  it('chunks one oversized Unicode entry at code-point boundaries and reassembles canonical JSON', () => {
    const message: PortableLlmMessage = {
      role: 'user',
      content: `前缀-${'🧪复杂 Unicode 内容'.repeat(5_000)}-后缀`,
    };
    const store = new PromptPreviewAuditSessionStore(ids());
    const prepared = store.createSession({ request: request([{ role: 'system', content: 's' }, message]) });
    const target = { kind: 'entry' as const, entryId: 'message.1', entryIndex: 1 };
    const chunks: Uint8Array[] = [];
    let cursor: string | undefined;

    do {
      const detailRequest = {
        sessionId: prepared.sessionId,
        expectedRevision: prepared.revision,
        target,
        ...(cursor === undefined ? {} : { cursor }),
        maxBytes: 257,
      };
      const chunk = store.getDetail(detailRequest);
      assertPromptPreviewAuditDetailChunk(chunk, detailRequest);
      chunks.push(chunk.canonicalUtf8);
      cursor = chunk.nextCursor;
    } while (cursor !== undefined);

    expect(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(concatenate(chunks)))).toEqual(message);
  });

  it('fails closed on foreign cursors/revisions and releases sessions idempotently', () => {
    const idFactory = ids();
    const store = new PromptPreviewAuditSessionStore({ ...idFactory, maxSessions: 1 });
    const prepared = store.createSession({ request: request(longMessages(60)) });

    expect(() => store.createSession({ request: request(longMessages(2)) })).toThrowError(
      expect.objectContaining({ code: 'capacity_exceeded' }),
    );
    expect(() =>
      store.getPage({
        mode: 'before',
        sessionId: prepared.sessionId,
        expectedRevision: prepared.revision,
        cursor: 'p.foreign',
        limit: 5,
        maxBytes: 4_096,
      })
    ).toThrowError(expect.objectContaining({ code: 'invalid_cursor' }));
    expect(() => store.getExactRequest(prepared.sessionId, 'revision.stale')).toThrowError(
      expect.objectContaining({ code: 'stale_revision' }),
    );
    expect(() => {
      store.release({
        sessionId: prepared.sessionId,
        expectedRevision: 'revision.stale',
      });
    }).toThrowError(PromptPreviewAuditError);
    store.release({ sessionId: prepared.sessionId, expectedRevision: prepared.revision });
    store.release({ sessionId: prepared.sessionId, expectedRevision: prepared.revision });
    expect(store.size).toBe(0);
  });
});

function concatenate(chunks: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
