import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { buildConversationMessagePage, buildConversationMessageWindowAround, buildConversationTimelinePage, type ChatMessage } from 'memeloop';
import { messageToConversationEvent } from 'memeloop/conversation';
import React from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentChatView } from '../agent/AgentChatView.js';
import { captureHistoryAnchor } from '../chat/thread/scrollPaging.js';
import type { WebMemeLoopChatAdapter } from '../chat/types.js';
import { twentyToolHistory } from './fixtures/twentyToolHistory.js';

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
});
function makeAdapter(): WebMemeLoopChatAdapter {
  const data = twentyToolHistory();
  return {
    conversationId: data.conversationId,
    messages: data.latest.items,
    hasMoreBefore: true,
    hasMoreAfter: false,
    isAtLiveTail: false,
    isRunning: false,
    isLoading: false,
    error: null,
    sendMessage: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    deleteTurn: vi.fn(async () => {}),
    retryTurn: vi.fn(async () => {}),
  };
}

describe('history paging and tool disclosure', () => {
  it('anchors visible expanded tool cards ahead of surrounding folded-window context', () => {
    const viewport = document.createElement('div');
    viewport.innerHTML =
      '<div data-memeloop-message-id="question"></div><details open data-memeloop-history-anchor="tools:turn"><div data-memeloop-history-anchor="call:first"></div><div data-memeloop-history-anchor="call:last"></div></details><div data-memeloop-message-id="answer"></div>';
    const positions = [[0, 600], [24, 100], [116, 500], [172, 226], [226, 280], [510, 590]];
    [viewport, ...viewport.querySelectorAll<HTMLElement>('*')].forEach((node, index) => {
      const [top, bottom] = positions[index];
      vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({ top, bottom } as DOMRect);
    });
    expect(captureHistoryAnchor(viewport, 'before', true)).toEqual({ key: 'call:first', pixelOffset: 172 });
    expect(captureHistoryAnchor(viewport, 'after', true)).toEqual({ key: 'call:last', pixelOffset: 226 });
    expect(captureHistoryAnchor(viewport, 'before')).toEqual({ key: 'question', pixelOffset: 24 });
    expect(captureHistoryAnchor(viewport, 'after')).toEqual({ key: 'answer', pixelOffset: 510 });
  });

  it.each([false, true])('fills a short window inside 240 folded tools using at most eight exact visible-message reads (serial=%s)', async serial => {
    const data = twentyToolHistory();
    const tools: ChatMessage[] = Array.from({ length: 240 }, (_, index) => ({
      ...data.canonical[122],
      messageId: `large-tool-${index}`,
      content: `Large tool result ${index}`,
      parts: [{ type: 'tool-result', toolCallId: `large-call-${index}`, toolName: 'inspect', result: `Large tool result ${index}` }],
    }));
    const following: ChatMessage[] = Array.from({ length: 8 }, (_, index) => ({
      ...data.canonical[0],
      messageId: `following-${index}`,
      turnId: `following-${index - index % 2}`,
      role: index % 2 ? 'assistant' : 'user',
      content: `Following ${index}`,
      parts: [],
    }));
    const activity = serial
      ? tools.flatMap((tool, index) => [{
        ...tool,
        messageId: `large-call-row-${index}`,
        role: 'assistant' as const,
        content: '',
        parts: [{ type: 'tool-call' as const, toolCallId: `large-call-${index}`, toolName: 'inspect', arguments: { index } }],
      }, tool])
      : tools;
    const canonical = [...data.canonical.slice(0, 122), ...activity, data.canonical.at(-1)!, ...following]
      .map((message, index) => ({ ...message, originSequence: index + 1, timestamp: index + 1, lamportClock: index + 1 }));
    const events = canonical.map(messageToConversationEvent);
    const page = buildConversationMessagePage(canonical.slice(160, 210), data.conversationId, { limit: 50, maxBytes: 256 * 1024, direction: 'backward' }, 'large-v1');
    const timeline = buildConversationTimelinePage(events, data.conversationId, { limit: 50, maxBytes: 256 * 1024 }, 'large-v1');
    if (page.reset || timeline.reset) throw new Error('unexpected fixture reset');
    const readExact = (messageId: string, turnId: string, expectedRevision: string, cursor?: string) => {
      const result = buildConversationMessageWindowAround(events, data.conversationId, {
        focus: { kind: 'message', messageId, turnId, ...(cursor ? { cursor } : {}) },
        expectedRevision,
        maxMessages: 1,
        maxBytes: 32 * 1024,
      }, 'large-v1');
      return result.reset ? undefined : result.items[0];
    };
    const adapter = {
      ...makeAdapter(),
      messages: page.items,
      timeline,
      hasMoreAfter: true,
      loadMoreBefore: vi.fn(),
      loadMoreAfter: vi.fn(),
      loadMessageDetail: vi.fn(),
      readTimelineMessage: vi.fn<NonNullable<WebMemeLoopChatAdapter['readTimelineMessage']>>(async (entry, expectedRevision, signal) => {
        signal.throwIfAborted();
        return readExact(entry.messageId, entry.turnId, expectedRevision, entry.cursor);
      }),
      readTurnRoot: vi.fn<NonNullable<WebMemeLoopChatAdapter['readTurnRoot']>>(async (turnId, expectedRevision, signal) => {
        signal.throwIfAborted();
        return readExact(turnId, turnId, expectedRevision);
      }),
    };
    const view = render(<AgentChatView adapter={adapter} showTimeline={false} />);
    expect(await screen.findByText('Inspect twenty documents')).toBeVisible();
    if (!serial) expect(await screen.findByText('Earlier question 119')).toBeVisible();
    expect(await screen.findByText('Following 0')).toBeVisible();
    expect(screen.getByText('All twenty documents have been checked.')).toBeVisible();
    expect(adapter.readTimelineMessage.mock.calls.length + adapter.readTurnRoot.mock.calls.length).toBe(8);
    expect(adapter.readTimelineMessage.mock.calls.every(([entry]) => entry.preview.trim().length > 0)).toBe(true);
    expect(adapter.loadMoreBefore).not.toHaveBeenCalled();
    expect(adapter.loadMoreAfter).not.toHaveBeenCalled();
    expect(adapter.loadMessageDetail).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId('tool-disclosure')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('tool-group-disclosure').querySelector('summary')!);
    expect(screen.getAllByTestId('tool-disclosure')).toHaveLength(serial ? 25 : 50);
    fireEvent.click(screen.getAllByTestId('tool-disclosure')[0].querySelector('summary')!);
    expect(await screen.findByText(serial ? 'Large tool result 19' : 'Large tool result 38')).toBeVisible();
    view.rerender(<AgentChatView adapter={{ ...adapter }} showTimeline={false} />);
    expect(adapter.readTimelineMessage.mock.calls.length + adapter.readTurnRoot.mock.calls.length).toBe(8);
  });

  it('does not initialize a history window by scrolling to the bottom or loading another page', async () => {
    const scrollTo = vi.spyOn(HTMLElement.prototype, 'scrollTo');
    const adapter = { ...makeAdapter(), hasMoreAfter: true, loadMoreBefore: vi.fn(async () => {}), loadMoreAfter: vi.fn(async () => {}) };
    render(<AgentChatView adapter={adapter} showTimeline={false} />);
    await act(async () => {
      await new Promise<void>(resolve =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            resolve();
          })
        )
      );
    });
    expect(scrollTo).not.toHaveBeenCalled();
    expect(adapter.loadMoreBefore).not.toHaveBeenCalled();
    expect(adapter.loadMoreAfter).not.toHaveBeenCalled();
    scrollTo.mockRestore();
  });

  it('restores after the host state and external message runtime both commit a completed page', async () => {
    const data = twentyToolHistory();
    let complete!: () => void;
    const pending = new Promise<void>(resolve => {
      complete = resolve;
    });
    const adapter = makeAdapter();
    function Host() {
      const [messages, setMessages] = React.useState(data.latest.items);
      return (
        <AgentChatView
          adapter={{
            ...adapter,
            messages,
            loadMoreBefore: async () => {
              await pending;
              setMessages(data.earlier.items);
            },
          }}
          showTimeline={false}
        />
      );
    }
    render(<Host />);
    const viewport = screen.getByTestId('conversation-viewport');
    const group = screen.getByText('20 loaded direct calls').closest('details')!;
    viewport.scrollTop = 20;
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 });
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 400 } as DOMRect);
    // Measure the committed DOM, not host state: the runtime can still display
    // the old list in the first render after the host resolves its request.
    vi.spyOn(group, 'getBoundingClientRect').mockImplementation(() => {
      const top = (group.textContent?.includes('20 loaded direct calls') ? 60 : 200) - viewport.scrollTop;
      return { top, bottom: top + 40 } as DOMRect;
    });
    fireEvent.wheel(viewport, { deltaY: -100 });
    await act(async () => {
      complete();
      await pending;
    });
    await waitFor(() => {
      expect(viewport.scrollTop).toBe(160);
    });
    expect(group.getBoundingClientRect().top).toBe(40);
  });

  it('keeps twenty result-only calls clickable and expanded when their actual calls arrive in an earlier page', async () => {
    const data = twentyToolHistory();
    expect(data.canonical).toHaveLength(143);
    expect(data.latest.items).toHaveLength(21);
    const adapter = makeAdapter();
    adapter.loadMessageDetail = vi.fn();
    const view = render(<AgentChatView adapter={adapter} showTimeline={false} />);
    const summary = screen.getByText('20 loaded direct calls');
    const group = summary.closest('details')!;
    expect(getComputedStyle(group).borderInlineStartWidth).not.toBe('2px');
    expect(within(group).queryAllByTestId('tool-disclosure')).toHaveLength(0);
    fireEvent.click(summary);
    const cards = within(group).getAllByTestId('tool-disclosure');
    expect(cards).toHaveLength(20);
    fireEvent.click(cards[0].querySelector('summary')!);
    expect(await within(cards[0]).findByText('Checked document 1')).toBeVisible();
    view.rerender(<AgentChatView adapter={{ ...adapter, messages: data.earlier.items }} showTimeline={false} />);
    expect(screen.getByText('20 tool calls').closest('details')).toBe(group);
    expect(group).toHaveAttribute('open');
    const first = within(group).getAllByTestId('tool-disclosure')[0];
    expect(first).toBe(cards[0]);
    expect(first).toHaveAttribute('open');
    expect(within(first).getByTestId('tool-call-input')).toHaveTextContent('Document 1');
    expect(adapter.loadMessageDetail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('20 tool calls'));
    expect(within(group).queryAllByTestId('tool-disclosure')).toHaveLength(0);
    expect(getComputedStyle(group).borderInlineStartWidth).not.toBe('2px');
    fireEvent.click(screen.getByText('20 tool calls'));
    expect(within(group).getAllByTestId('tool-disclosure')).toHaveLength(20);
  });

  it('loads near the top once while pending and preserves the visible collapsed-group pixel anchor', async () => {
    const data = twentyToolHistory();
    const adapter = makeAdapter();
    let finish!: () => void;
    let loaded = false;
    const pending = new Promise<void>(resolve => {
      finish = resolve;
    });
    adapter.loadMoreBefore = vi.fn(() => pending);
    const view = render(<AgentChatView adapter={adapter} showTimeline={false} />);
    expect(screen.queryByRole('button', { name: 'Load earlier messages' })).toBeNull();
    const viewport = screen.getByTestId('conversation-viewport');
    const group = screen.getByText('20 loaded direct calls').closest('details')!;
    viewport.scrollTop = 20;
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => loaded ? 1300 : 900 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 });
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(() => ({ top: 0, bottom: 400 } as DOMRect));
    vi.spyOn(group, 'getBoundingClientRect').mockImplementation(() => ({ top: loaded ? 180 : 40, bottom: loaded ? 220 : 80 } as DOMRect));
    fireEvent.scroll(viewport);
    await waitFor(() => {
      expect(adapter.loadMoreBefore).toHaveBeenCalledTimes(1);
    });
    for (let index = 0; index < 10; index++) fireEvent.scroll(viewport);
    await act(async () => {
      loaded = true;
      view.rerender(<AgentChatView adapter={{ ...adapter, messages: data.earlier.items }} showTimeline={false} />);
      finish();
      await pending;
    });
    await waitFor(() => {
      expect(viewport.scrollTop).toBe(160);
    });
    expect(adapter.loadMoreBefore).toHaveBeenCalledTimes(1);
  });
  it('loads on an upward wheel gesture when collapsed history does not overflow', async () => {
    const adapter = makeAdapter();
    adapter.loadMoreBefore = vi.fn(async () => {});
    render(<AgentChatView adapter={adapter} showTimeline={false} />);
    const viewport = screen.getByTestId('conversation-viewport');
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 400 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 });
    fireEvent.wheel(viewport, { deltaY: 100 });
    expect(adapter.loadMoreBefore).not.toHaveBeenCalled();
    fireEvent.wheel(viewport, { deltaY: -100 });
    expect(adapter.loadMoreBefore).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByTestId('tool-disclosure')).toHaveLength(0);
    await act(async () => {
      await new Promise<void>(resolve =>
        requestAnimationFrame(() => {
          resolve();
        })
      );
    });
  });
  it('preserves the visible tool-group anchor when paging forward evicts earlier rows', async () => {
    const data = twentyToolHistory();
    const adapter = { ...makeAdapter(), messages: data.earlier.items, hasMoreAfter: true, loadMoreBefore: vi.fn(async () => {}) };
    let finish!: () => void;
    let loaded = false;
    const pending = new Promise<void>(resolve => {
      finish = resolve;
    });
    const loadMoreAfter = vi.fn(() => pending);
    const view = render(<AgentChatView adapter={{ ...adapter, loadMoreAfter }} showTimeline={false} />);
    expect(screen.queryByRole('button', { name: /Load (earlier|later) messages/ })).toBeNull();
    const viewport = screen.getByTestId('conversation-viewport');
    const group = screen.getByText('20 tool calls').closest('details')!;
    viewport.scrollTop = 500;
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 });
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 400 } as DOMRect);
    vi.spyOn(group, 'getBoundingClientRect').mockImplementation(() => ({ top: loaded ? 30 : 100, bottom: loaded ? 60 : 130 } as DOMRect));
    fireEvent.scroll(viewport);
    await waitFor(() => {
      expect(loadMoreAfter).toHaveBeenCalledTimes(1);
    });
    for (let index = 0; index < 10; index++) fireEvent.wheel(viewport, { deltaY: 100 });
    await act(async () => {
      loaded = true;
      view.rerender(<AgentChatView adapter={{ ...adapter, messages: data.latest.items, loadMoreAfter }} showTimeline={false} />);
      finish();
      await pending;
    });
    await waitFor(() => {
      expect(viewport.scrollTop).toBe(430);
    });
    fireEvent.scroll(viewport);
    await act(async () => {
      await new Promise<void>(resolve =>
        requestAnimationFrame(() => {
          resolve();
        })
      );
    });
    expect(loadMoreAfter).toHaveBeenCalledTimes(1);
    expect(adapter.loadMoreBefore).not.toHaveBeenCalled();
  });

  it('loads only the requested direction in a short window and returns directly to the tail', async () => {
    const loadMoreBefore = vi.fn(async () => {});
    const loadMoreAfter = vi.fn(async () => {});
    const jumpToLatest = vi.fn(async () => {});
    const adapter = { ...makeAdapter(), hasMoreAfter: true, loadMoreBefore, loadMoreAfter, jumpToLatest };
    const view = render(<AgentChatView adapter={adapter} showTimeline={false} />);
    const viewport = screen.getByTestId('conversation-viewport');
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 400 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 });
    fireEvent.wheel(viewport, { deltaY: 100 });
    await act(async () => {
      await new Promise<void>(resolve =>
        requestAnimationFrame(() => {
          resolve();
        })
      );
    });
    expect(loadMoreAfter).toHaveBeenCalledTimes(1);
    expect(loadMoreBefore).not.toHaveBeenCalled();
    view.rerender(<AgentChatView adapter={{ ...adapter }} showTimeline={false} />);
    for (let index = 0; index < 10; index++) fireEvent.scroll(viewport);
    await act(async () => {
      await new Promise<void>(resolve =>
        requestAnimationFrame(() => {
          resolve();
        })
      );
    });
    expect(loadMoreAfter).toHaveBeenCalledTimes(1);
    fireEvent.wheel(viewport, { deltaY: -100 });
    await act(async () => {
      await new Promise<void>(resolve =>
        requestAnimationFrame(() => {
          resolve();
        })
      );
    });
    expect(loadMoreBefore).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('pending-new-messages')).toBeNull();
    fireEvent.keyDown(viewport, { key: 'End', ctrlKey: true });
    await waitFor(() => {
      expect(jumpToLatest).toHaveBeenCalledTimes(1);
    });
    expect(loadMoreBefore).toHaveBeenCalledTimes(1);
    expect(loadMoreAfter).toHaveBeenCalledTimes(1);
  });

  it.each([{ direction: 'before' as const, displacement: 378 }, { direction: 'after' as const, displacement: -432 }])(
    'anchors a visible child when $direction paging changes tools inside an unmoved group',
    async ({ direction, displacement }) => {
      const data = twentyToolHistory();
      let loaded = false;
      let finish!: () => void;
      const pending = new Promise<void>(resolve => {
        finish = resolve;
      });
      const load = vi.fn(() => pending);
      const adapter = {
        ...makeAdapter(),
        hasMoreAfter: true,
        messages: direction === 'before' ? data.latest.items : data.earlier.items,
        loadMoreBefore: load,
        loadMoreAfter: load,
      };
      const view = render(<AgentChatView adapter={adapter} showTimeline={false} />);
      const summary = screen.getByText(direction === 'before' ? '20 loaded direct calls' : '20 tool calls');
      fireEvent.click(summary);
      const group = summary.closest('details')!;
      const cards = within(group).getAllByTestId('tool-disclosure');
      const viewport = screen.getByTestId('conversation-viewport');
      viewport.scrollTop = 500;
      Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1200 });
      Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 700 });
      vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 700 } as DOMRect);
      vi.spyOn(group, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 1200 } as DOMRect);
      const target = direction === 'before' ? cards[0] : cards.at(-1)!;
      vi.spyOn(target, 'getBoundingClientRect').mockImplementation(() => ({ top: 100 + (loaded ? displacement : 0), bottom: 140 + (loaded ? displacement : 0) } as DOMRect));
      if (direction === 'before') viewport.scrollTop = 20;
      const originalTop = viewport.scrollTop;
      fireEvent.wheel(viewport, { deltaY: direction === 'before' ? -100 : 100 });
      await waitFor(() => {
        expect(load).toHaveBeenCalledTimes(1);
      });
      await act(async () => {
        loaded = true;
        view.rerender(<AgentChatView adapter={{ ...adapter, messages: direction === 'before' ? data.earlier.items : data.latest.items }} showTimeline={false} />);
        finish();
        await pending;
      });
      await waitFor(() => {
        expect(viewport.scrollTop).toBe(originalTop + displacement);
      });
    },
  );
});
