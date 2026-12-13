import { describe, expect, it, vi } from 'vitest';
import type { AgentFrameworkContext } from '../../types.js';
import { conversationIdentityPrompt, generateTaskConversationTitle, initialConversationTitle, parseConversationIdentity } from '../conversationTitle.js';

describe('child conversation titles', () => {
  it('uses the task first line without splitting visible Unicode characters', () => {
    expect(initialConversationTitle('  First line\nDetailed instructions')).toBe('First line');
    expect(initialConversationTitle('👨‍👩‍👧‍👦'.repeat(60))).toMatch(/^(👨‍👩‍👧‍👦)+…$/u);
    expect(new TextEncoder().encode(initialConversationTitle('👨‍👩‍👧‍👦'.repeat(60))).length).toBeLessThanOrEqual(512);
  });
  it('keeps the durable first line without a title capability or after cancellation', async () => {
    const resolveModelBindings = vi.fn();
    await expect(generateTaskConversationTitle({ resolveModelBindings } as unknown as AgentFrameworkContext, 'child', 'First line\nDetails')).resolves.toBe(false);
    expect(resolveModelBindings).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort(new Error('Stop'));
    const generateConversationTitle = vi.fn();
    const setConversationTitleIfUnchanged = vi.fn();
    await expect(generateTaskConversationTitle(
      {
        generateConversationTitle,
        localNodeId: 'desktop',
        operationSignal: controller.signal,
        storage: { setConversationTitleIfUnchanged } as unknown as AgentFrameworkContext['storage'],
      },
      'child',
      'Task',
    )).resolves.toBe(false);
    expect(generateConversationTitle).not.toHaveBeenCalled();
    expect(setConversationTitleIfUnchanged).not.toHaveBeenCalled();
  });
});

it('generates an independent short name in the same title request, including unchanged titles', async () => {
  const generateConversationTitle = vi.fn(async () => '{"title":"Task","shortName":"小栈"}');
  const setConversationTitleIfUnchanged = vi.fn(async () => true);
  await expect(generateTaskConversationTitle(
    {
      generateConversationTitle,
      localNodeId: 'desktop',
      storage: { setConversationTitleIfUnchanged } as unknown as AgentFrameworkContext['storage'],
    },
    'child',
    'Task',
  )).resolves.toBe(true);
  expect(generateConversationTitle).toHaveBeenCalledTimes(1);
  expect(setConversationTitleIfUnchanged).toHaveBeenCalledWith({
    conversationId: 'child',
    expectedTitle: 'Task',
    expectedTitleEventId: 'metadata:create:child',
    title: 'Task',
    shortName: '小栈',
    originNodeId: 'desktop',
  });
  expect(conversationIdentityPrompt('Task')).toContain('"shortName"');
});

it('accepts structured and legacy responses, bounds names, and rejects broken JSON as a title', () => {
  expect(parseConversationIdentity('```json\n{"title":"Descriptive task title","shortName":"Astra"}\n```')).toEqual({ title: 'Descriptive task title', shortName: 'Astra' });
  expect(parseConversationIdentity('Legacy title')).toEqual({ title: 'Legacy title' });
  expect(parseConversationIdentity('{"title":')).toEqual({ title: '' });
  expect(parseConversationIdentity('{"title":"Task","shortName":"abcdefghijklmnop"}').shortName).toBe('abcdefghijk…');
});
