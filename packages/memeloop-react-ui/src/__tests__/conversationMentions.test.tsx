import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { type ConversationMentionPort, findConversationMentionQuery, type MentionableConversation } from '../chat/conversationMentions.js';
import { useConversationMentions } from '../chat/useConversationMentions.js';

const targets = [{ conversationId: 'a', title: 'Same title' }, { conversationId: 'b', title: 'Same title' }];
function port(): ConversationMentionPort {
  return { search: vi.fn().mockResolvedValue(targets), createRequestId: vi.fn().mockReturnValue('request'), deliver: vi.fn().mockResolvedValue(undefined) };
}

describe('conversation mentions', () => {
  it('searches titles including spaces and does not treat email addresses as a mention', () => {
    expect(findConversationMentionQuery('Tell @Same title')).toEqual({ start: 5, query: 'Same title' });
    expect(findConversationMentionQuery('person@example.com')).toBeUndefined();
    expect(findConversationMentionQuery('hello@Same')).toBeUndefined();
  });

  it('routes duplicate titles by the selected ID and retains the delivery ID after failure', async () => {
    const host = port();
    vi.mocked(host.deliver).mockRejectedValueOnce(new Error('lost response')).mockResolvedValue(undefined);
    const { result, rerender } = renderHook(({ text }) => useConversationMentions('source', host, text), { initialProps: { text: 'Hello @Same' } });
    await waitFor(() => {
      expect(result.current.results).toHaveLength(2);
    });
    act(() => {
      expect(result.current.select(targets[1])).toBe('Hello ');
    });
    rerender({ text: 'Hello ' });
    await act(async () => {
      await expect(result.current.send('Hello')).rejects.toThrow('lost response');
    });
    expect(result.current.selected[0].conversationId).toBe('b');
    await act(async () => {
      expect(await result.current.send('Hello')).toBe(true);
    });
    expect(host.deliver).toHaveBeenNthCalledWith(1, { requestId: 'request', sourceConversationId: 'source', recipientConversationIds: ['b'], text: 'Hello' });
    expect(vi.mocked(host.deliver).mock.calls[0]).toEqual(vi.mocked(host.deliver).mock.calls[1]);
    expect(host.createRequestId).toHaveBeenCalledTimes(1);
    expect(result.current.selected).toEqual([]);
  });

  it('ignores stale search results and aborts searches when the conversation changes', async () => {
    const pending: Array<{ resolve: (value: readonly MentionableConversation[]) => void; signal: AbortSignal }> = [];
    const host = port();
    host.search = vi.fn(({ signal }) => new Promise<readonly MentionableConversation[]>(resolve => pending.push({ resolve, signal })));
    const { result, rerender } = renderHook(({ id, text }) => useConversationMentions(id, host, text), { initialProps: { id: 'source', text: '@old' } });
    rerender({ id: 'source', text: '@new' });
    expect(pending[0].signal.aborted).toBe(true);
    await act(async () => {
      pending[1].resolve([targets[1]]);
    });
    await act(async () => {
      pending[0].resolve([targets[0]]);
    });
    expect(result.current.results).toEqual([targets[1]]);
    act(() => {
      result.current.select(targets[1]);
    });
    rerender({ id: 'other-source', text: '@new' });
    expect(result.current.selected).toEqual([]);
    expect(pending[1].signal.aborted).toBe(true);
  });

  it('does not accept a fabricated selection and never falls back to normal send after inbox failure', async () => {
    const host = port();
    const { result } = renderHook(() => useConversationMentions('source', host, '@Same'));
    await waitFor(() => {
      expect(result.current.results).toHaveLength(2);
    });
    act(() => {
      result.current.select({ conversationId: 'forbidden', title: 'Same title' });
    });
    expect(result.current.selected).toEqual([]);
    expect(await result.current.send('ordinary')).toBe(false);
    act(() => {
      result.current.select(targets[0]);
    });
    vi.mocked(host.deliver).mockRejectedValue(new Error('access revoked'));
    await act(async () => {
      await expect(result.current.send('hello')).rejects.toThrow('access revoked');
    });
    expect(result.current.selected).toEqual([targets[0]]);
  });
});
