import { describe, expect, it, vi } from 'vitest';

import {
  assertCanonicalConversationEvent,
  assertCanonicalConversationEventDraft,
  assertCanonicalConversationEventDrafts,
  assertCanonicalConversationEvents,
  canonicalConversationEventBytes,
  compareConversationLoopCheckpointEvents,
  CONVERSATION_EVENT_LIMITS,
  conversationEventAttachmentReferences,
  isConversationEvent,
  MAX_CONVERSATION_EVENT_BYTES,
  normalizeCanonicalConversationEvent,
} from '../events.js';

const messageEvent = {
  eventId: 'message-1',
  conversationId: 'conversation-1',
  originNodeId: 'node-a',
  originSequence: 1,
  lamportClock: 1,
  timestamp: 1,
  kind: 'message',
  message: {
    messageId: 'message-1',
    turnId: 'message-1',
    role: 'user',
    content: 'hello',
    parts: [],
  },
} as const;

describe('isConversationEvent', () => {
  it('normalizes attached resources by host, kind and identifier without changing defaults', () => {
    const event = { eventId: 'refs', conversationId: 'chat', originNodeId: 'desktop', originSequence: 1, lamportClock: 1, timestamp: 1, kind: 'metadataPatch' };
    const wiki = { nodeId: 'a', type: 'wiki', workspaceId: 'notes' };
    const folder = { nodeId: 'a', type: 'folder', path: 'notes' };
    const other = { ...wiki, nodeId: 'b' };
    const renamed = { ...wiki, name: 'Notes' };
    const patch = { wiki: null, resources: [wiki, { ...folder, name: undefined }, other, renamed] };
    expect(normalizeCanonicalConversationEvent({ ...event, patch })).toEqual({ ...event, patch: { wiki: null, resources: [renamed, folder, other] } });
    for (
      const resources of [
        null,
        {},
        [null],
        [{ ...wiki, type: 'file' }],
        [{ ...wiki, path: '/private' }],
        [{ ...folder, nodeId: '' }],
        [{ ...wiki, workspaceId: ' ' }],
        [{ ...folder, path: 'a\0b' }],
        [{ ...wiki, name: 1 }],
        [{ ...folder, name: 'x'.repeat(48 * 1024) }],
      ]
    ) {
      expect(isConversationEvent({ ...event, patch: { wiki: null, resources } })).toBe(false);
    }
  });

  it('keeps explicit tool selections and clears distinct from an absent metadata field', () => {
    const draft = { eventId: 'tools', conversationId: 'chat', originNodeId: 'desktop', timestamp: 1, kind: 'metadataPatch' };
    const event = { ...draft, originSequence: 1, lamportClock: 1 };
    for (const disabledTools of [[], ['tiddler-search', '工作区.工具'], ['界'.repeat(170) + 'ab'], Array.from({ length: 256 }, (_, i) => `tool-${i}`)]) {
      const patch = { disabledTools };
      assertCanonicalConversationEventDraft({ ...draft, patch });
      expect(normalizeCanonicalConversationEvent({ ...event, patch })).toEqual({ ...event, patch });
    }
    expect(normalizeCanonicalConversationEvent({ ...event, patch: { title: 'chat', disabledTools: undefined } }))
      .toEqual({ ...event, patch: { title: 'chat' } });
    expect(() => {
      assertCanonicalConversationEventDraft({ ...draft, patch: { disabledTools: undefined } });
    }).toThrow();
  });

  it('rejects malformed or oversized selections as a whole, including when other fields are valid', () => {
    const event = { eventId: 'tools', conversationId: 'chat', originNodeId: 'desktop', originSequence: 1, lamportClock: 1, timestamp: 1, kind: 'metadataPatch' };
    const invalid = [
      null,
      false,
      'tool',
      {},
      ['ok', 1],
      [''],
      [' '],
      [' tool'],
      ['tool '],
      ['a\u0000b'],
      ['\uD800'],
      ['same', 'same'],
      new Array(1),
      ['界'.repeat(171)],
      Array.from({ length: 257 }, (_, i) => `tool-${i}`),
    ];
    for (const disabledTools of invalid) {
      const candidate = { ...event, patch: { title: 'valid', disabledTools } };
      expect(isConversationEvent(candidate)).toBe(false);
      expect(() => {
        assertCanonicalConversationEvent(candidate);
      }).toThrow(/invalid canonical conversation event/);
    }
    const ids = Array.from({ length: 96 }, (_, i) => String(i).padEnd(508, 'x'));
    const last = 'y'.repeat(92);
    expect(JSON.stringify([...ids, last])).toHaveLength(48 * 1024);
    expect(isConversationEvent({ ...event, patch: { disabledTools: [...ids, last] } })).toBe(true);
    expect(isConversationEvent({ ...event, patch: { disabledTools: [...ids, last + 'z'] } })).toBe(false);
  });

  it('keeps the execution host separate from the author of a metadata patch', () => {
    const event = {
      eventId: 'target-1',
      conversationId: 'conversation-1',
      originNodeId: 'phone',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      kind: 'metadataPatch',
      patch: { executionPeerId: 'desktop' },
    };
    expect(normalizeCanonicalConversationEvent(event)).toEqual(event);
    for (const executionPeerId of ['', ' ', ' desk', 'desk\n', 'x'.repeat(513), { kind: 'local' }]) {
      expect(isConversationEvent({ ...event, patch: { executionPeerId } })).toBe(false);
    }
  });

  it('carries portable avatar references through canonical metadata events and attachment discovery', () => {
    const reference = { contentHash: 'sha256:' + 'a'.repeat(64), filename: 'avatar.png', mimeType: 'image/png', size: 68 };
    const event = {
      eventId: 'avatar-1',
      conversationId: 'conversation-1',
      originNodeId: 'node-a',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      kind: 'metadataPatch',
      patch: { avatar: reference },
    };
    const normalized = normalizeCanonicalConversationEvent(event);
    expect(conversationEventAttachmentReferences(normalized)).toEqual([reference]);
    expect(normalizeCanonicalConversationEvent({ ...event, patch: { avatar: null } })).toMatchObject({ patch: { avatar: null } });
    expect(conversationEventAttachmentReferences(normalizeCanonicalConversationEvent({ ...event, patch: { avatar: null } }))).toEqual([]);
    expect(isConversationEvent({ ...event, patch: { avatar: 'data:image/png;base64,abc' } })).toBe(false);
    expect(isConversationEvent({ ...event, patch: { avatar: { ...reference, localPath: 'C:/private/avatar.png' } } })).toBe(false);
    expect(isConversationEvent({ ...event, patch: { avatar: { ...reference, contentHash: 'invalid' } } })).toBe(false);
  });

  it('accepts a canonical message event', () => {
    expect(isConversationEvent(messageEvent)).toBe(true);
  });

  it('rejects unknown fields and message/event identity drift', () => {
    expect(isConversationEvent({ ...messageEvent, unexpected: true })).toBe(false);
    expect(isConversationEvent({
      ...messageEvent,
      message: { ...messageEvent.message, messageId: 'different' },
    })).toBe(false);
  });

  it('rejects attachment parts in compaction control events', () => {
    expect(isConversationEvent({
      eventId: 'compaction-1',
      conversationId: 'conversation-1',
      originNodeId: 'node-a',
      originSequence: 2,
      lamportClock: 2,
      timestamp: 2,
      kind: 'compaction',
      mode: 'summary',
      boundary: {
        version: 2,
        coveredVersion: { 'node-a': 1 },
        coveredMessageCountByOrigin: { 'node-a': 1 },
        coveredUserTurnCountByOrigin: { 'node-a': 1 },
        droppedMessageCount: 1,
        droppedTurnCount: 1,
      },
      summary: {
        turnId: 'summary-turn',
        content: 'summary',
        parts: [{
          type: 'attachment',
          attachment: { contentHash: 'hash', filename: 'a', mimeType: 'text/plain', size: 1 },
        }],
      },
    })).toBe(false);
  });

  it('accepts durable agent-run references and rejects empty or type-incomplete references', () => {
    expect(isConversationEvent({
      ...messageEvent,
      message: {
        ...messageEvent.message,
        detailRef: {
          type: 'agent-run',
          runId: 'run-1',
          nodeId: 'node-a',
          resourceVersion: 'version-1',
        },
      },
    })).toBe(true);
    expect(isConversationEvent({
      ...messageEvent,
      message: {
        ...messageEvent.message,
        detailRef: { type: 'agent-run', runId: '', resourceVersion: 'version-1' },
      },
    })).toBe(false);
    expect(isConversationEvent({
      ...messageEvent,
      message: {
        ...messageEvent.message,
        detailRef: { type: 'terminal-session', nodeId: 'node-a' },
      },
    })).toBe(false);
  });

  it('accepts a coverage-only checkpoint without projecting summary text', () => {
    expect(isConversationEvent({
      eventId: 'coverage-1',
      conversationId: 'conversation-1',
      originNodeId: 'node-a',
      originSequence: 2,
      lamportClock: 2,
      timestamp: 2,
      kind: 'compaction',
      mode: 'coverage-only',
      boundary: {
        version: 2,
        coveredVersion: { 'node-a': 1 },
        coveredMessageCountByOrigin: {},
        coveredUserTurnCountByOrigin: {},
        droppedMessageCount: 0,
        droppedTurnCount: 0,
      },
      summary: null,
    })).toBe(true);
  });

  it('accepts a bounded loop checkpoint as a non-message conversation event', () => {
    const checkpoint = {
      eventId: 'checkpoint-1',
      conversationId: 'conversation-1',
      originNodeId: 'node-a',
      originSequence: 2,
      lamportClock: 2,
      timestamp: 2,
      kind: 'loopCheckpoint',
      checkpoint: {
        key: 'quality-gate:1:attempt',
        result: { accepted: true, score: 0.95 },
      },
    } as const;
    expect(isConversationEvent(checkpoint)).toBe(true);
    expect(canonicalConversationEventBytes(checkpoint).byteLength).toBeGreaterThan(0);
    const { lamportClock: _lamportClock, originSequence: _originSequence, ...draft } = checkpoint;
    expect(() => {
      assertCanonicalConversationEventDraft(draft);
    }).not.toThrow();
  });

  it('rejects malformed and unbounded loop checkpoints', () => {
    const checkpoint = {
      eventId: 'checkpoint-1',
      conversationId: 'conversation-1',
      originNodeId: 'node-a',
      originSequence: 2,
      lamportClock: 2,
      timestamp: 2,
      kind: 'loopCheckpoint',
      checkpoint: { key: 'completed', result: { accepted: true } },
    } as const;
    for (
      const invalid of [
        { ...checkpoint, checkpoint: { key: '', result: true } },
        { ...checkpoint, checkpoint: { key: 'completed', result: undefined } },
        { ...checkpoint, checkpoint: { key: 'completed', result: 'x'.repeat(4 * 1024 * 1024 + 1) } },
        { ...checkpoint, checkpoint: { key: 'completed', result: true, unknown: true } },
      ]
    ) {
      expect(isConversationEvent(invalid)).toBe(false);
      expect(() => {
        assertCanonicalConversationEvent(invalid);
      }).toThrow(/canonical conversation event/);
    }
  });

  it('defines one deterministic LWW order for checkpoint projection on every replica', () => {
    const base = {
      eventId: 'checkpoint-a',
      conversationId: 'conversation-1',
      originNodeId: 'node-a',
      originSequence: 2,
      lamportClock: 5,
      timestamp: 2,
      kind: 'loopCheckpoint',
      checkpoint: { key: 'state:progress', result: 1 },
    } as const;
    expect(compareConversationLoopCheckpointEvents(base, { ...base, lamportClock: 6 })).toBeLessThan(0);
    expect(compareConversationLoopCheckpointEvents(base, { ...base, originNodeId: 'node-b' })).toBeLessThan(0);
    expect(compareConversationLoopCheckpointEvents(base, { ...base, originSequence: 3 })).toBeLessThan(0);
    expect(compareConversationLoopCheckpointEvents(base, { ...base, eventId: 'checkpoint-b' })).toBeLessThan(0);
  });

  it('normalizes only known optional undefined fields before canonical encoding', () => {
    const withKnownUndefined = {
      ...messageEvent,
      message: { ...messageEvent.message, metadata: undefined },
    };
    expect(() => {
      assertCanonicalConversationEvent(withKnownUndefined);
    }).not.toThrow();
    expect(canonicalConversationEventBytes(withKnownUndefined)).toEqual(
      canonicalConversationEventBytes(messageEvent),
    );
    const normalized = normalizeCanonicalConversationEvent(withKnownUndefined);
    expect(normalized.kind).toBe('message');
    if (normalized.kind !== 'message') throw new Error('expected normalized message event');
    expect(Object.hasOwn(normalized.message, 'metadata')).toBe(false);
    expect(Object.hasOwn(withKnownUndefined.message, 'metadata')).toBe(true);
    expect(() => {
      assertCanonicalConversationEvent({
        ...messageEvent,
        message: { ...messageEvent.message, metadata: { arbitrary: undefined } },
      });
    }).toThrow('invalid canonical conversation event');
  });

  it('rejects accessors, cycles, non-JSON values, and oversized events before persistence', () => {
    const read = vi.fn(() => 'attacker');
    const accessorMetadata = Object.defineProperty({}, 'value', {
      enumerable: true,
      get: read,
    });
    expect(() => {
      assertCanonicalConversationEvent({
        ...messageEvent,
        message: { ...messageEvent.message, metadata: accessorMetadata },
      });
    }).toThrow('invalid canonical conversation event');
    expect(read).not.toHaveBeenCalled();

    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const invalid of [cycle, { value: Number.NaN }, { value: 1n }]) {
      expect(() => {
        assertCanonicalConversationEvent({
          ...messageEvent,
          message: { ...messageEvent.message, metadata: invalid },
        });
      }).toThrow('invalid canonical conversation event');
    }
    expect(() => {
      assertCanonicalConversationEvent({
        ...messageEvent,
        message: {
          ...messageEvent.message,
          content: 'x'.repeat(MAX_CONVERSATION_EVENT_BYTES + 1),
        },
      });
    }).toThrow('invalid canonical conversation event');
  });

  it('enforces UTF-8 field bounds and nonnegative safe durations', () => {
    const atByteBoundary = '😀'.repeat(CONVERSATION_EVENT_LIMITS.identifierBytes / 4);
    expect(() => {
      assertCanonicalConversationEvent({
        ...messageEvent,
        eventId: atByteBoundary,
        message: { ...messageEvent.message, messageId: atByteBoundary, turnId: atByteBoundary },
      });
    }).not.toThrow();
    expect(() => {
      assertCanonicalConversationEvent({
        ...messageEvent,
        eventId: `${atByteBoundary}😀`,
        message: {
          ...messageEvent.message,
          messageId: `${atByteBoundary}😀`,
          turnId: `${atByteBoundary}😀`,
        },
      });
    }).toThrow('invalid canonical conversation event schema');
    for (const duration of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => {
        assertCanonicalConversationEvent({
          ...messageEvent,
          message: { ...messageEvent.message, duration },
        });
      }).toThrow('invalid canonical conversation event');
    }
  });

  it('bounds arrays and nested metadata independently of the total frame size', () => {
    const call = { id: 'call-1', toolName: 'lookup', arguments: {} };
    expect(() => {
      assertCanonicalConversationEvent({
        ...messageEvent,
        message: {
          ...messageEvent.message,
          toolCalls: Array.from(
            { length: CONVERSATION_EVENT_LIMITS.toolCalls + 1 },
            () => call,
          ),
        },
      });
    }).toThrow('invalid canonical conversation event schema');

    let nested: Record<string, unknown> = {};
    for (let depth = 0; depth <= CONVERSATION_EVENT_LIMITS.metadataDepth; depth += 1) {
      nested = { nested };
    }
    expect(() => {
      assertCanonicalConversationEvent({
        ...messageEvent,
        message: { ...messageEvent.message, metadata: nested },
      });
    }).toThrow('invalid canonical conversation event schema');
  });

  it('accepts finite JSON fractions in tool data and metadata', () => {
    expect(() => {
      assertCanonicalConversationEvent({
        ...messageEvent,
        message: {
          ...messageEvent.message,
          metadata: { top_p: 0.95, temperature: -0.25 },
          toolCalls: [{ id: 'call-1', toolName: 'move', arguments: { x: 1.5, y: -2.75 } }],
          parts: [{
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'move',
            parameters: { confidence: 0.875 },
            result: 'ok',
          }],
        },
      });
    }).not.toThrow();
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => {
        assertCanonicalConversationEvent({
          ...messageEvent,
          message: { ...messageEvent.message, metadata: { invalid } },
        });
      }).toThrow('invalid canonical conversation event');
    }
  });

  it('requires canonical attachment hashes and safe bounded attachment metadata', () => {
    const valid = {
      contentHash: `sha256:${'a'.repeat(64)}`,
      filename: 'context.txt',
      mimeType: 'text/plain',
      size: CONVERSATION_EVENT_LIMITS.attachmentBytes,
    };
    expect(() => {
      assertCanonicalConversationEvent({
        ...messageEvent,
        message: { ...messageEvent.message, attachments: [valid] },
      });
    }).not.toThrow();
    for (
      const attachment of [
        { ...valid, contentHash: `SHA256:${'a'.repeat(64)}` },
        { ...valid, filename: '../context.txt' },
        { ...valid, mimeType: 'not-a-mime' },
        { ...valid, size: CONVERSATION_EVENT_LIMITS.attachmentBytes + 1 },
      ]
    ) {
      expect(() => {
        assertCanonicalConversationEvent({
          ...messageEvent,
          message: { ...messageEvent.message, attachments: [attachment] },
        });
      }).toThrow('invalid canonical conversation event schema');
    }
  });

  it('prevalidates a whole batch before the caller can begin its transaction', () => {
    const persist = vi.fn();
    const invalid = {
      ...messageEvent,
      eventId: 'message-2',
      message: { ...messageEvent.message, messageId: 'message-2', metadata: { value: 1n } },
    };
    expect(() => {
      assertCanonicalConversationEvents([messageEvent, invalid]);
      persist();
    }).toThrow('invalid canonical conversation event');
    expect(persist).not.toHaveBeenCalled();
  });

  it('prevalidates local drafts before allocating causal coordinates', () => {
    const { lamportClock: _lamportClock, originSequence: _originSequence, ...draft } = messageEvent;
    expect(() => {
      assertCanonicalConversationEventDraft(draft);
    }).not.toThrow();
    expect(() => {
      assertCanonicalConversationEventDraft(messageEvent);
    }).toThrow(
      'invalid canonical conversation event draft schema',
    );
    expect(() => {
      assertCanonicalConversationEventDrafts([
        draft,
        {
          ...draft,
          eventId: 'message-2',
          message: {
            ...draft.message,
            messageId: 'message-2',
            content: 'x'.repeat(MAX_CONVERSATION_EVENT_BYTES + 1),
          },
        },
      ]);
    }).toThrow('invalid canonical conversation event');
  });
});
