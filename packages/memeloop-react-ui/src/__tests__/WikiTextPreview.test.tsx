import { act, fireEvent, render } from '@testing-library/react';
import type { ConversationMessageListProjection } from 'memeloop';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RenderedMessageContent } from '../chat/content/RenderedMessageContent.js';

const message: ConversationMessageListProjection = {
  messageId: 'answer',
  conversationId: 'chat',
  turnId: 'turn',
  role: 'assistant',
  timestamp: 1,
  lamportClock: 1,
  originNodeId: 'node',
  originSequence: 1,
  content: '[[Notes]]',
  contentType: 'text/vnd.tiddlywiki',
};

afterEach(() => {
  vi.useRealTimers();
});

function loadFrame(container: HTMLElement) {
  const frame = container.querySelector('iframe')!;
  frame.contentDocument!.body.innerHTML = '<main id="message-body"></main>';
  fireEvent.load(frame);
  return frame.contentDocument!.body;
}

describe('WikiText preview scope', () => {
  it('cancels a pending revision and never publishes its result, even for the same text', async () => {
    const calls: { signal: AbortSignal; resolve: (html: string) => void }[] = [];
    const renderHtml = (_text: string, signal: AbortSignal) => new Promise<string>(resolve => calls.push({ signal, resolve }));
    const row = (wikiRevision: number) => <RenderedMessageContent message={message} renderHtml={renderHtml} wikiRevision={wikiRevision} />;
    const view = render(row(1));
    view.rerender(row(2));
    expect(calls[0].signal.aborted).toBe(true);
    await act(async () => {
      calls[0].resolve('<p>old</p>');
    });
    expect(view.container.querySelector('iframe')).toBeNull();
    await act(async () => {
      calls[1].resolve('<p>new</p>');
    });
    expect(loadFrame(view.container).textContent).toBe('new');
  });

  it('keeps the frame but hides the old Wiki while the replacement is pending', async () => {
    const view = render(<RenderedMessageContent message={message} renderHtml={async () => 'private'} wikiRevision={1} />);
    await act(async () => {});
    const frame = view.container.querySelector('iframe')!;
    loadFrame(view.container);
    const pending = () => new Promise<string>(() => {});
    view.rerender(<RenderedMessageContent message={message} renderHtml={pending} wikiRevision={1} />);
    expect(view.container.querySelector('iframe')).toBe(frame);
    expect(getComputedStyle(frame).display).toBe('none');
    expect(view.container.textContent).toBe(message.content);
  });

  it('reuses only successful exact finals for the same renderer, revision, node and message on remount', async () => {
    const rpc = vi.fn(async (text: string) => `<p>${text}</p>`);
    const mount = async (overrides: Partial<typeof message> = {}, revision = 1, renderHtml = rpc) => {
      const view = render(<RenderedMessageContent message={{ ...message, ...overrides }} renderHtml={renderHtml} wikiRevision={revision} />);
      await act(async () => {});
      expect(view.container.querySelector('iframe')).not.toBeNull();
      view.unmount();
    };
    await mount();
    await mount();
    expect(rpc).toHaveBeenCalledTimes(1);
    await mount({ originNodeId: 'other' });
    await mount({ conversationId: 'other' });
    await mount({ messageId: 'other' });
    await mount({ content: 'edited' });
    await mount({}, 2);
    expect(rpc).toHaveBeenCalledTimes(6);
    const other = vi.fn(async () => 'other');
    await mount({}, 2, other);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('does not cache unavailable responses or unversioned renders', async () => {
    const renderHtml = vi.fn<() => Promise<string | undefined>>().mockResolvedValueOnce(undefined).mockResolvedValue('ok');
    for (const revision of [1, 1, undefined, undefined]) {
      const view = render(<RenderedMessageContent message={message} renderHtml={renderHtml} wikiRevision={revision} />);
      await act(async () => {});
      view.unmount();
    }
    expect(renderHtml).toHaveBeenCalledTimes(4);
  });
});

describe('WikiText incremental display', () => {
  it('appends only new blocks, resolves their links once and reconciles the final host document', async () => {
    vi.useFakeTimers();
    const first = '[[One]]\r\n\r\n';
    const second = '[[Two]]\n\n';
    const links = { resolve: vi.fn((href: string) => `wiki:${href}`), open: vi.fn() };
    const one = '<p><a href="#One">One</a></p>';
    const two = '<p><a href="#Two">Two</a></p>';
    const renderHtml = vi.fn(async (source: string) => source === first ? one : source === second ? two : one + two + '<p>host rule</p>');
    const row = (content: string, streaming = true) => <RenderedMessageContent message={{ ...message, content }} isStreaming={streaming} renderHtml={renderHtml} links={links} />;
    const view = render(row(first));
    await act(async () => {});
    const body = loadFrame(view.container);
    const anchor = body.querySelector('a')!;
    view.rerender(row(first + second));
    await act(() => vi.advanceTimersByTimeAsync(220));
    expect(renderHtml.mock.calls.map(([text]) => text)).toEqual([first, second]);
    expect(links.resolve.mock.calls).toEqual([['#One'], ['#Two']]);
    expect(body.querySelector('a')).toBe(anchor);
    expect(body.textContent).toBe('OneTwo');
    view.rerender(row(first + second, false));
    await act(async () => {});
    expect(renderHtml.mock.calls.at(-1)?.[0]).toBe(first + second);
    expect(body.textContent).toBe('OneTwohost rule');
    expect(body.querySelector('a')).toBe(anchor);
  });

  it.each([
    '\\define name() value\n\n<<name>>',
    '```\ncode\n\nmore\n```',
    '<$let name="test">\n\n<<name>>\n\n</$let>',
    '<<<\nquote\n\nmore\n<<<',
    "''one\n\ntwo''",
    '{{one\n\ntwo}}',
    '|a|b|\n|c|d|\n\n* list',
    '$$$text/plain\n\nmore\n$$$',
  ])('does not split scoped or multiline input: %s', async content => {
    const renderHtml = vi.fn(async (text: string) => text);
    const row = (streaming: boolean) => <RenderedMessageContent message={{ ...message, content }} renderHtml={renderHtml} isStreaming={streaming} />;
    const view = render(row(true));
    await act(async () => {});
    view.rerender(row(false));
    await act(async () => {});
    expect(renderHtml.mock.calls.map(([text]) => text)).toEqual([content]);
  });

  it('discards a checkpoint on rewrite and flushes the last incomplete paragraph on idle', async () => {
    vi.useFakeTimers();
    const renderHtml = vi.fn(async (source: string) => `<p>${source}</p>`);
    const row = (content: string) => <RenderedMessageContent message={{ ...message, content }} renderHtml={renderHtml} isStreaming />;
    const view = render(row('old\n\n'));
    await act(async () => {});
    view.rerender(row('new\n\npartial'));
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(renderHtml.mock.calls.map(([text]) => text)).toEqual(['old\n\n', 'new\n\n', 'partial']);
    expect(loadFrame(view.container).textContent).toBe('new\n\npartial');
  });

  it('does not poll a failed checkpoint and retries the full source once on completion', async () => {
    vi.useFakeTimers();
    const renderHtml = vi.fn(async (_text: string) => undefined);
    const content = 'closed\n\npartial';
    const row = (streaming: boolean) => <RenderedMessageContent message={{ ...message, content }} renderHtml={renderHtml} isStreaming={streaming} />;
    const view = render(row(true));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(renderHtml).toHaveBeenCalledTimes(1);
    view.rerender(row(false));
    await act(async () => {});
    expect(renderHtml.mock.calls.map(([text]) => text)).toEqual(['closed\n\n', content]);
    expect(view.container.textContent).toBe(content);
  });
});

describe('WikiText RPC cost', () => {
  const paragraphs = Array.from({ length: 100 }, (_, i) => `第 ${i + 1} 段：请查看 [[Notes]]，跟踪本次改动。`.padEnd(94, '文') + '\n\n').join('');
  const widget = `<$let name="example">\n\n${paragraphs}</$let>`;

  it.each([
    { kind: 'paragraphs', text: paragraphs, step: 24, interval: 80 },
    { kind: 'widget', text: widget, step: 24, interval: 80 },
    { kind: 'slow tokens', text: '答'.repeat(120), step: 1, interval: 300 },
  ])('measures $kind through the actual message component', async ({ kind, text, step, interval }) => {
    vi.useFakeTimers();
    const requests: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const renderHtml = async (source: string, signal: AbortSignal) => {
      requests.push(source);
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, 40));
      inFlight--;
      signal.throwIfAborted();
      return `<p>${source.length}</p>`;
    };
    const row = (content: string, streaming: boolean) => (
      <RenderedMessageContent message={{ ...message, content }} renderHtml={renderHtml} isStreaming={streaming} wikiRevision={1} />
    );
    const view = render(row(text.slice(0, step), true));
    for (let offset = step; offset < text.length; offset += step) {
      await act(() => vi.advanceTimersByTimeAsync(interval));
      view.rerender(row(text.slice(0, offset + step), true));
    }
    view.rerender(row(text, false));
    await act(() => vi.runAllTimersAsync());
    const bytes = requests.reduce((sum, source) => sum + new TextEncoder().encode(source).length, 0);
    const sourceBytes = new TextEncoder().encode(text).length;
    console.info({ kind, updates: Math.ceil(text.length / step), sourceBytes, calls: requests.length, bytes, peak });
    expect(peak).toBe(1);
    expect(requests.at(-1)).toBe(text);
    expect(requests.length).toBeGreaterThan(1);
    if (kind === 'paragraphs') {
      const closed = requests.findIndex(source => source.endsWith('\n\n'));
      expect(closed).toBeGreaterThanOrEqual(0);
      expect(requests.slice(closed + 1, -1).some(source => source.startsWith('第 1 段'))).toBe(false);
      expect(bytes).toBeLessThan(4 * sourceBytes);
    } else {
      expect(requests.every(source => text.startsWith(source))).toBe(true);
      expect(bytes).toBeLessThan(12 * sourceBytes);
    }
    expect(requests.length).toBeLessThan(Math.ceil(text.length / step) / 3);
  });
});
