import { useEffect, useRef, useState } from 'react';
import { cachedWikiText, cacheWikiText } from './wikiTextCache.js';

export type WikiTextRenderer = (text: string, signal: AbortSignal) => Promise<string | undefined>;

const WIKITEXT_PREVIEW_INTERVAL_MS = 220;
const QUIET_MS = 1200;
const MAX_BATCH_WAIT_MS = 2400;

interface PreviewInput {
  text: string;
  streaming: boolean;
}

interface Preview {
  text: string;
  html: string;
  appendFrom?: string;
}

// Only checkpoint simple, blank-line terminated paragraphs. A blank line by
// itself doesn't close a widget, pragma, typed block, comment or inline run.
// Never promote the assembled HTML to a final document (hosts can add rules).
function paragraphEnd(text: string) {
  const lf = text.lastIndexOf('\n\n');
  const crlf = text.lastIndexOf('\n\r\n');
  if (lf < 0 && crlf < 0) return 0;
  if (/[\\<`{]|''|\/\/|__|~~|\^\^|,,|@@|"""|\$\$\$|\[img|^[ \t]*[|*#;:>]/im.test(text)) return 0;
  return lf > crlf ? lf + 2 : crlf + 3;
}

function createPreviewQueue(
  render: WikiTextRenderer,
  messageKey: string,
  revision: number | undefined,
  publish: (preview: Preview | undefined, preservePrevious: boolean) => void,
  reportError: (error: unknown) => void,
) {
  const lifetime = new AbortController();
  let latest: PreviewInput | undefined;
  let processed: PreviewInput | undefined;
  let wholeHtml: string | undefined;
  let prefix: Preview | undefined;
  let lastStart = -Infinity;
  let lastUpdate = -Infinity;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function drain() {
    if (running || !latest || lifetime.signal.aborted) return;
    const { text, streaming } = latest;
    if (processed?.text === text) {
      if (streaming || !processed.streaming) return;
      if (wholeHtml !== undefined) {
        cacheWikiText(render, messageKey, revision, text, wholeHtml);
        processed = latest;
        return;
      }
    }
    const now = Date.now();
    const wait = streaming ? lastStart + WIKITEXT_PREVIEW_INTERVAL_MS - now : 0;
    if (wait > 0) {
      timer = setTimeout(drain, wait);
      return;
    }
    // A pragma in a suffix would become a document-level instruction if sent
    // separately. Revert to the original document in that case or on edits.
    if (prefix && (!streaming || !text.startsWith(prefix.text) || text.includes('\\', prefix.text.length))) prefix = undefined;
    const offset = prefix?.text.length ?? 0;
    const tail = text.slice(offset);
    const end = streaming ? paragraphEnd(tail) : 0;
    // Throttling alone still sends every slow token, and quadratic bytes for
    // a long indivisible block. Batch growth, then flush on idle or completion.
    if (streaming && !end && processed && text.startsWith(processed.text)) {
      const growth = text.length - processed.text.length;
      const batch = Math.max(96, (processed.text.length - offset) / 4);
      const quietWait = lastUpdate + QUIET_MS - now;
      const batchWait = growth >= 8 ? lastStart + MAX_BATCH_WAIT_MS - now : Infinity;
      if (growth < batch && quietWait > 0 && batchWait > 0) {
        timer = setTimeout(drain, Math.min(quietWait, batchWait));
        return;
      }
    }
    const source = end ? tail.slice(0, end) : tail;
    const input = end ? { text: text.slice(0, offset + end), streaming } : latest;
    // On failure consume the update, not just the selected prefix. Otherwise
    // the pending tail would trigger retries indefinitely without new input.
    processed = latest;
    wholeHtml = undefined;
    running = true;
    lastStart = now;
    void (async () => {
      try {
        const cached = streaming ? undefined : cachedWikiText(render, messageKey, revision, text);
        const html = cached ?? await render(source, lifetime.signal);
        if (lifetime.signal.aborted || !latest?.text.startsWith(input.text)) return;
        if (html === undefined) {
          publish(undefined, streaming);
          return;
        }
        const preview = { text: input.text, html: (prefix?.html ?? '') + html, appendFrom: prefix?.html };
        processed = input;
        if (!prefix) wholeHtml = html;
        if (end) prefix = preview;
        if (!streaming && cached === undefined) cacheWikiText(render, messageKey, revision, text, html);
        publish(preview, false);
      } catch (error) {
        if (!lifetime.signal.aborted && latest?.text.startsWith(input.text)) {
          publish(undefined, streaming);
          reportError(error);
        }
      } finally {
        running = false;
        drain();
      }
    })();
  }

  return {
    update(input: PreviewInput) {
      clearTimeout(timer);
      latest = input;
      lastUpdate = Date.now();
      drain();
    },
    close() {
      lifetime.abort();
      clearTimeout(timer);
    },
  };
}

export function useWikiTextPreview(
  render: WikiTextRenderer | undefined,
  text: string,
  streaming: boolean,
  revision: number | undefined,
  onError: ((error: unknown) => void) | undefined,
  messageKey: string,
) {
  const queue = useRef<ReturnType<typeof createPreviewQueue> | undefined>(undefined);
  const errorHandler = useRef(onError);
  const [preview, setPreview] = useState<Preview & { renderer: WikiTextRenderer; revision: number | undefined }>();

  useEffect(() => {
    errorHandler.current = onError;
  }, [onError]);

  useEffect(() => {
    if (!render) {
      setPreview(undefined);
      return;
    }
    const active = createPreviewQueue(
      render,
      messageKey,
      revision,
      (value, preservePrevious) => {
        setPreview(previous => {
          if (value) return { ...value, renderer: render, revision };
          if (preservePrevious && previous?.renderer === render && previous.revision === revision) return previous;
        });
      },
      (error: unknown) => errorHandler.current?.(error),
    );
    queue.current = active;
    return () => {
      queue.current = undefined;
      active.close();
    };
  }, [render, revision, messageKey]);

  useEffect(() => {
    queue.current?.update({ text, streaming });
  }, [render, revision, messageKey, streaming, text]);

  if (!render || !preview) return;
  const stale = preview.renderer !== render || preview.revision !== revision;
  if (stale ? preview.text !== text : !text.startsWith(preview.text)) return;
  return { html: preview.html, appendFrom: preview.appendFrom, stale };
}
