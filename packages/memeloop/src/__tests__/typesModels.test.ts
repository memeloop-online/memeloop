import { describe, expect, it } from 'vitest';

import type { AgentDefinition } from '../agent/types.js';
import type { ChatMessage } from '../conversation/index.js';
import type { ConversationMeta } from '../sync/protocol.js';

import { AgentInstanceLatestStatus, AgentInstanceModel, AgentInstanceState, createInstanceDeltaFromDefinition, isUserInitiatedConversation } from '../types.js';

describe('memeloop types/models alignment', () => {
  it('isUserInitiatedConversation returns flag from ConversationMeta', () => {
    const meta: ConversationMeta = {
      conversationId: 'c1',
      title: 't',
      lastMessagePreview: '',
      lastMessageTimestamp: Date.now(),
      messageCount: 0,
      originNodeId: 'n1',
      originClock: 1,
      definitionId: 'def1',
      isUserInitiated: true,
    };

    expect(isUserInitiatedConversation(meta)).toBe(true);
  });

  it('createInstanceDeltaFromDefinition only keeps changed fields', () => {
    const base: AgentDefinition = {
      id: 'd1',
      name: 'base',
      description: 'desc',
      contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'sys' }] },
      toolPolicy: { allowedTools: ['t1'] },
      modelConfig: {
        providerId: 'p1',
        modelId: 'm1',
        parameters: { temperature: 0.5, maxOutputTokens: 1024 },
      },
      version: '1.0.0',
    };

    const overrides: Partial<AgentDefinition> = {
      name: 'base', // unchanged
      description: 'new-desc', // changed
      modelConfig: {
        providerId: 'p1',
        modelId: 'm2',
        parameters: { temperature: 0.5, maxOutputTokens: 1024 },
      }, // changed
    };

    const delta = createInstanceDeltaFromDefinition(base, overrides);

    expect(delta).toHaveProperty('description', 'new-desc');
    expect(delta).toHaveProperty('modelConfig');
    expect(Object.keys(delta)).not.toContain('name');
    expect(delta).not.toHaveProperty('contributions');
    expect(delta).not.toHaveProperty('toolPolicy');

    const cleared = {
      contributions: { prompts: [] },
      toolPolicy: { allowedTools: [], disabledTools: [] },
      workflowInputs: { brief: '' },
    };
    expect(createInstanceDeltaFromDefinition(base, cleared)).toStrictEqual(cleared);
    expect(base.contributions?.prompts?.[0].text).toBe('sys');
    expect(base.toolPolicy?.allowedTools).toEqual(['t1']);
  });

  it('AgentInstanceModel / ChatMessage runtime shape is consistent', () => {
    const msg: ChatMessage = {
      messageId: 'm1',
      turnId: 'm1',
      conversationId: 'a1',
      originNodeId: 'test-node-model',
      originSequence: 1,
      timestamp: Date.now(),
      lamportClock: 0,
      role: 'user',
      content: 'hello',
      parts: [{ type: 'text', text: 'hello' }],
      metadata: { foo: 'bar' },
    };

    const status: AgentInstanceLatestStatus = {
      state: 'working',
      message: msg,
      created: new Date(),
    };

    const instance: AgentInstanceModel = {
      id: 'def1',
      agentDefId: 'def1',
      description: 'd',
      contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 's' }] },
      toolPolicy: { allowedTools: [] },
      version: '1.0.0',
      messages: [msg],
      status,
      created: new Date(),
    };

    expect(instance.messages[0].content).toBe('hello');
    expect(instance.status.state).toBe<AgentInstanceState>('working');
  });
});
