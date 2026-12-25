import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { ConversationMessageListProjection } from 'memeloop';
import React, { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MemeLoopMessage } from '../chat/thread/MemeLoopMessage.js';
import type { MemeLoopAttachmentOpener, MemeLoopVisibleAttachmentLoader } from '../chat/visibleAttachmentHydration.js';

const hash = `sha256:${'a'.repeat(64)}`;

function projectedMessage(messageId = 'image-message'): ConversationMessageListProjection {
  return {
    messageId,
    turnId: messageId,
    conversationId: 'conversation',
    originNodeId: 'node',
    originSequence: 1,
    timestamp: 2,
    lamportClock: 3,
    role: 'user',
    content: 'durable image',
    metadata: {
      displayTruncation: {
        truncated: true,
        originalCharacterCount: 13,
        originalEstimatedBytes: 13,
        originalEstimatedRenderRows: 1,
        contentTruncated: false,
        omittedFields: ['attachments'],
        capability: 'detail',
      },
    },
  };
}

function composerFileMessage(file: File, messageId = 'composer-file-message'): ConversationMessageListProjection {
  return {
    messageId,
    turnId: messageId,
    conversationId: 'conversation',
    originNodeId: 'node',
    originSequence: 1,
    timestamp: 2,
    lamportClock: 3,
    role: 'user',
    content: 'composer image',
    metadata: { file },
  };
}

function successfulLoader(): MemeLoopVisibleAttachmentLoader {
  return vi.fn(async (request: Parameters<MemeLoopVisibleAttachmentLoader>[0]) => ({
    identity: request.identity,
    revision: request.revision,
    attachments: [{
      reference: { contentHash: hash, filename: 'visible.png', mimeType: 'image/png', size: 3 },
      source: { kind: 'bytes' as const, data: new Uint8Array([1, 2, 3]) },
    }],
  }));
}

type ObserverCallback = ConstructorParameters<typeof IntersectionObserver>[0];

class TestIntersectionObserver {
  public static readonly instances: TestIntersectionObserver[] = [];
  private readonly targets = new Set<Element>();

  public constructor(private readonly callback: ObserverCallback) {
    TestIntersectionObserver.instances.push(this);
  }

  public observe(target: Element) {
    this.targets.add(target);
  }

  public disconnect() {
    this.targets.clear();
  }

  public show(visible: boolean) {
    const entries = [...this.targets].map(target => ({ isIntersecting: visible, target }) as IntersectionObserverEntry);
    this.callback(entries, this as unknown as IntersectionObserver);
  }

  public unobserve(target: Element) {
    this.targets.delete(target);
  }

  public readonly root = null;
  public readonly rootMargin = '0px';
  public readonly thresholds = [0];
  public takeRecords = () => [];
}

async function showAll(visible = true) {
  await act(async () => {
    for (const observer of TestIntersectionObserver.instances) observer.show(visible);
  });
}

beforeEach(() => {
  TestIntersectionObserver.instances.length = 0;
  vi.stubGlobal('IntersectionObserver', TestIntersectionObserver);
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:visible-image') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('explicit file actions', () => {
  const reference = { contentHash: hash, filename: '<script>demo.html', mimeType: 'text/html', size: 512 };
  const loader: MemeLoopVisibleAttachmentLoader = async ({ identity, revision }) => ({ identity, revision, attachments: [], files: [reference] });

  it('keeps a captionless delivery visible until its host provides file metadata', async () => {
    const message = { ...projectedMessage(), role: 'assistant' as const, content: '' };
    const view = render(<MemeLoopMessage message={message} labels={{ attachmentAlt: '附件' }} />);
    expect(screen.getByText('附件')).toBeVisible();
    view.rerender(<MemeLoopMessage message={message} labels={{ attachmentAlt: '附件' }} loadVisibleAttachments={loader} />);
    await showAll();
    expect(await screen.findByText(reference.filename)).toBeVisible();
    expect(screen.queryByText('附件')).toBeNull();
    expect(screen.queryByText('…')).toBeNull();
  });

  it('does not render active content and retries a failed host action without refetching the metadata', async () => {
    const open = vi.fn<MemeLoopAttachmentOpener>().mockRejectedValueOnce(new Error('private location')).mockResolvedValue(undefined);
    const load = vi.fn(loader);
    const onOperationError = vi.fn();
    const message = { ...projectedMessage(), role: 'assistant' as const, content: 'Here is the report.' };
    const { container } = render(<MemeLoopMessage message={message} loadVisibleAttachments={load} openAttachment={open} onOperationError={onOperationError} />);
    expect(load).not.toHaveBeenCalled();
    await showAll();
    const button = await screen.findByRole('button', { name: 'Open or save: <script>demo.html' });
    expect(screen.getByText('Here is the report.')).toBeInTheDocument();
    expect(screen.getByText(reference.filename)).toBeVisible();
    expect(container.querySelector('iframe,script,video,object,embed')).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(button);
    const retry = await screen.findByRole('button', { name: 'Retry: <script>demo.html' });
    expect(onOperationError).toHaveBeenCalledWith(expect.any(Error), 'open-attachment');
    expect(screen.queryByText('private location')).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole('button', { name: 'Open or save: <script>demo.html' })).toBeEnabled();
    expect(open).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
    const { identity, revision } = load.mock.calls[0][0];
    expect(open).toHaveBeenCalledWith({ identity, revision, reference, signal: expect.any(AbortSignal) });
  });

  it('offers a fresh metadata read after rejection, prevents double opens and aborts on replacement', async () => {
    const load = vi.fn(loader).mockRejectedValueOnce(new Error('offline'));
    const open = vi.fn<MemeLoopAttachmentOpener>(() => new Promise(() => {}));
    const message = { ...projectedMessage(), role: 'assistant' as const, content: '' };
    const view = render(<MemeLoopMessage message={message} loadVisibleAttachments={load} openAttachment={open} />);
    await showAll();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    const button = await screen.findByRole('button', { name: /Open or save/ });
    expect(load).toHaveBeenCalledTimes(2);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(open).toHaveBeenCalledTimes(1);
    view.rerender(<MemeLoopMessage message={projectedMessage('other')} />);
    expect(open.mock.calls[0][0].signal.aborted).toBe(true);
    expect(screen.queryByText(reference.filename)).toBeNull();
  });
});

describe('visible durable image hydration UI', () => {
  it('does not create or render a composer SVG preview', async () => {
    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'active.svg', { type: 'image/svg+xml' });
    render(<MemeLoopMessage message={composerFileMessage(svg)} />);
    await act(async () => Promise.resolve());

    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByTestId('message-image-attachment')).not.toBeInTheDocument();
  });

  it('renders a safe composer raster without click behavior and revokes it on unmount', async () => {
    const raster = new File([new Uint8Array([1, 2, 3])], 'safe.png', { type: 'image/png' });
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const view = render(<MemeLoopMessage message={composerFileMessage(raster)} />);

    const image = await screen.findByTestId('message-image-attachment');
    expect(image).toHaveAttribute('src', 'blob:visible-image');
    expect(image).toHaveStyle({ cursor: 'default' });
    image.click();
    expect(open).not.toHaveBeenCalled();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:visible-image');
  });

  it('contains a safe composer object URL allocation failure without leaking a preview', async () => {
    vi.mocked(URL.createObjectURL).mockImplementationOnce(() => {
      throw new Error('composer object URL allocation failed');
    });
    const raster = new File([new Uint8Array([1, 2, 3])], 'safe.avif', { type: 'image/avif' });

    expect(() => render(<MemeLoopMessage message={composerFileMessage(raster)} />)).not.toThrow();
    await act(async () => Promise.resolve());
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByTestId('message-image-attachment')).not.toBeInTheDocument();
  });

  it('revokes a prior safe composer URL when replaced by an unsafe File', async () => {
    const raster = new File([new Uint8Array([1, 2, 3])], 'safe.webp', { type: 'image/webp' });
    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'active.svg', { type: 'image/svg+xml' });
    const view = render(<MemeLoopMessage message={composerFileMessage(raster)} />);
    expect(await screen.findByTestId('message-image-attachment')).toBeInTheDocument();

    view.rerender(<MemeLoopMessage message={composerFileMessage(svg)} />);
    await waitFor(() => {
      expect(screen.queryByTestId('message-image-attachment')).not.toBeInTheDocument();
    });
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:visible-image');
  });

  it('does not read an offscreen message and renders it after visibility', async () => {
    const loader = successfulLoader();
    render(<MemeLoopMessage message={projectedMessage()} loadVisibleAttachments={loader} />);
    await act(async () => Promise.resolve());
    expect(loader).not.toHaveBeenCalled();

    await showAll();
    const image = await screen.findByRole('img', { name: 'Attachment: visible.png' });
    expect(image).toHaveAttribute('src', 'blob:visible-image');
    expect(image).toHaveStyle({ cursor: 'default' });
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    image.click();
    expect(open).not.toHaveBeenCalled();
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith(expect.objectContaining({
      maxCount: 8,
      maxBytes: 16 * 1024 * 1024,
      references: [],
      referencesOmitted: true,
      signal: expect.any(AbortSignal),
    }));
  });

  it('deduplicates StrictMode and duplicate visible consumers', async () => {
    let resolve!: (value: Awaited<ReturnType<MemeLoopVisibleAttachmentLoader>>) => void;
    const loader = vi.fn((request: Parameters<MemeLoopVisibleAttachmentLoader>[0]) =>
      new Promise<Awaited<ReturnType<MemeLoopVisibleAttachmentLoader>>>(done => {
        resolve = value => {
          done(value);
        };
      }).then(() => ({
        identity: request.identity,
        revision: request.revision,
        attachments: [{
          reference: { contentHash: hash, filename: 'visible.png', mimeType: 'image/png', size: 3 },
          source: { kind: 'bytes' as const, data: new Uint8Array([1, 2, 3]) },
        }],
      }))
    );
    render(
      <StrictMode>
        <MemeLoopMessage message={projectedMessage()} loadVisibleAttachments={loader} />
        <MemeLoopMessage message={projectedMessage()} loadVisibleAttachments={loader} />
      </StrictMode>,
    );
    await showAll();
    await waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      resolve(null);
    });
    expect(await screen.findAllByRole('img', { name: 'Attachment: visible.png' })).toHaveLength(2);
  });

  it('aborts exactly one shared request after the final consumer unmounts', async () => {
    let signal: AbortSignal | undefined;
    const loader = vi.fn((request: Parameters<MemeLoopVisibleAttachmentLoader>[0]) => {
      signal = request.signal;
      return new Promise<null>(() => {});
    });
    const view = render(
      <>
        <MemeLoopMessage message={projectedMessage()} loadVisibleAttachments={loader} />
        <MemeLoopMessage message={projectedMessage()} loadVisibleAttachments={loader} />
      </>,
    );
    await showAll();
    await waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(1);
    });
    let abortCount = 0;
    signal?.addEventListener('abort', () => {
      abortCount += 1;
    });
    expect(signal?.aborted).toBe(false);
    view.unmount();
    await act(async () => Promise.resolve());
    expect(signal?.aborted).toBe(true);
    expect(abortCount).toBe(1);
  });

  it('revokes Web object URLs on unmount', async () => {
    const view = render(<MemeLoopMessage message={projectedMessage()} loadVisibleAttachments={successfulLoader()} />);
    await showAll();
    expect(await screen.findByTestId('message-image-attachment')).toBeInTheDocument();
    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:visible-image');
  });

  it('revokes a partial Blob URL transaction and reports creation failure', async () => {
    const createObjectUrl = vi.mocked(URL.createObjectURL);
    createObjectUrl
      .mockReturnValueOnce('blob:first-image')
      .mockImplementationOnce(() => {
        throw new Error('object URL allocation failed');
      });
    const onError = vi.fn();
    const loader: MemeLoopVisibleAttachmentLoader = vi.fn(async (request: Parameters<MemeLoopVisibleAttachmentLoader>[0]) => ({
      identity: request.identity,
      revision: request.revision,
      attachments: [
        {
          reference: { contentHash: hash, filename: 'first.png', mimeType: 'image/png', size: 3 },
          source: { kind: 'bytes' as const, data: new Uint8Array([1, 2, 3]) },
        },
        {
          reference: { contentHash: `sha256:${'b'.repeat(64)}`, filename: 'second.png', mimeType: 'image/png', size: 3 },
          source: { kind: 'bytes' as const, data: new Uint8Array([4, 5, 6]) },
        },
      ],
    }));
    render(<MemeLoopMessage message={projectedMessage()} loadVisibleAttachments={loader} onAttachmentHydrationError={onError} />);
    await showAll();

    expect(await screen.findByText('Attachment preview could not be loaded.')).toBeInTheDocument();
    expect(createObjectUrl).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:first-image');
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'object URL allocation failed' }));
    const attachmentSurface = screen.getByTestId('user-message-surface');
    expect(within(attachmentSurface).queryByRole('img')).not.toBeInTheDocument();
    expect(within(attachmentSurface).queryByTestId('message-image-attachment')).not.toBeInTheDocument();
    expect(screen.getByTestId('participant-identicon')).toBeInTheDocument();
  });

  it('releases and revokes when hidden, then performs a fresh read when visible again', async () => {
    const loader = successfulLoader();
    render(<MemeLoopMessage message={projectedMessage()} loadVisibleAttachments={loader} />);
    await showAll();
    expect(await screen.findByRole('img', { name: 'Attachment: visible.png' })).toBeInTheDocument();
    expect(loader).toHaveBeenCalledTimes(1);

    await showAll(false);
    await waitFor(() => {
      expect(screen.queryByRole('img', { name: 'Attachment: visible.png' })).not.toBeInTheDocument();
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:visible-image');
    await act(async () => Promise.resolve());

    await showAll();
    expect(await screen.findByRole('img', { name: 'Attachment: visible.png' })).toBeInTheDocument();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
  });

  it('rejects over-limit pages without creating a URL', async () => {
    const loader: MemeLoopVisibleAttachmentLoader = vi.fn(async (request: Parameters<MemeLoopVisibleAttachmentLoader>[0]) => ({
      identity: request.identity,
      revision: request.revision,
      attachments: Array.from({ length: request.maxCount + 1 }, (_, index) => ({
        reference: {
          contentHash: `sha256:${index.toString(16).padStart(64, '0')}`,
          filename: `${index}.png`,
          mimeType: 'image/png',
          size: 1,
        },
        source: { kind: 'bytes' as const, data: new Uint8Array([index]) },
      })),
    }));
    render(<MemeLoopMessage message={projectedMessage()} loadVisibleAttachments={loader} />);
    await showAll();
    expect(await screen.findByText('Attachment preview could not be loaded.')).toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});
