import { act, renderHook, waitFor } from '@testing-library/react';
import type { ConversationMessageListProjection } from 'memeloop';
import { expect, it, vi } from 'vitest';
import { useConversationPresentation } from '../chat/useConversationPresentation.js';

it('clears previous-host identities and aborts pending reads when the metadata client changes', async () => {
  const message = {
    messageId: 'inbox',
    conversationId: 'current',
    turnId: 'turn',
    role: 'user',
    content: '',
    timestamp: 1,
    lamportClock: 1,
    originNodeId: 'node',
    originSequence: 1,
    metadata: { conversationInbox: { references: [{ sourceConversationId: 'source', sourceTitle: 'Snapshot', messages: [{ messageId: 'anchor' }] }] } },
  } as ConversationMessageListProjection;
  const signals: AbortSignal[] = [];
  const release = vi.fn();
  const first = {
    fetchAgent: vi.fn(async (_id: string, options?: { signal?: AbortSignal }) => {
      signals.push(options!.signal!);
      return { name: 'Previous host' };
    }),
    subscribeToUpdates: vi.fn(() => release),
  };
  let finish: (value: { name: string }) => void = () => {};
  const next = {
    fetchAgent: vi.fn((_id: string, options?: { signal?: AbortSignal }) => {
      signals.push(options!.signal!);
      return new Promise<{ name: string }>(resolve => {
        finish = resolve;
      });
    }),
    subscribeToUpdates: vi.fn(() => release),
  };
  const options = {
    conversationId: 'current',
    title: 'Current',
    userLabel: 'You',
    messages: [message],
    createId: () => 'draft',
    openConversation: vi.fn(async () => {}),
    onError: vi.fn(),
  };
  const { result, rerender, unmount } = renderHook(({ client }) => useConversationPresentation({ ...options, metadataClient: client }), { initialProps: { client: first } });
  await waitFor(() => {
    expect(result.current.participants?.byConversationId?.source?.name).toBe('Previous host');
  });
  rerender({ client: next });
  expect(result.current.participants?.byConversationId?.source).toBeUndefined();
  expect(signals[0].aborted).toBe(true);
  await act(async () => {
    finish({ name: 'Next host' });
  });
  expect(result.current.participants?.byConversationId?.source?.name).toBe('Next host');
  unmount();
  expect(signals[1].aborted).toBe(true);
  expect(release).toHaveBeenCalledTimes(2);
});

it('uses short names for live participant identity without replacing descriptive titles', async () => {
  let update: (value: { name?: string; shortName?: string }) => void = () => {};
  const metadataClient = {
    fetchAgent: vi.fn(async () => ({ name: 'Review all release changes', shortName: 'Scout' })),
    subscribeToUpdates: vi.fn((_id: string, listener: typeof update) => {
      update = listener;
      return () => {};
    }),
  };
  const options = {
    conversationId: 'current',
    title: 'Fix the release pipeline',
    shortName: 'Astra',
    userLabel: 'You',
    metadataClient,
    createId: () => 'draft',
    openConversation: vi.fn(async () => {}),
    onError: vi.fn(),
  };
  const { result, rerender } = renderHook(({ title }) => useConversationPresentation({ ...options, title }), { initialProps: { title: options.title } });
  expect(result.current.participants?.agent?.name).toBe('Astra');
  act(() => {
    result.current.participants?.observeConversation?.('source');
  });
  await waitFor(() => {
    expect(result.current.participants?.byConversationId?.source?.name).toBe('Scout');
  });
  act(() => {
    update({ name: 'Manually renamed conversation' });
  });
  expect(result.current.participants?.byConversationId?.source?.name).toBe('Scout');
  act(() => {
    update({ shortName: 'Nova' });
  });
  expect(result.current.participants?.byConversationId?.source?.name).toBe('Nova');
  rerender({ title: 'Manually renamed current conversation' });
  expect(result.current.participants?.agent?.name).toBe('Astra');
  expect(options.title).toBe('Fix the release pipeline');
});
