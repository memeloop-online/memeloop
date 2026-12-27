import { containsSecrets } from '../orchestration/security/secretRedaction.js';
import type { MemeLoopRuntime, MemeLoopRuntimeUpdate } from '../runtime.js';
import { SESSION_BRIDGE_LIMITS as limits, type SessionBridgeNoticeReason, type SessionBridgeStatus, type SessionBridgeUpdate, terminal, validBridgeId } from './sessionBridge.js';
import type { SessionBridgeSession } from './sessionBridgeHandler.js';

/** Only public assistant output. Never stringify a step, a provider part or an error. */
function assistantText(update: MemeLoopRuntimeUpdate): string | undefined {
  if (update.type !== 'agent-step' || update.step.type !== 'message') return;
  const { data } = update.step;
  if (typeof data === 'string') return data;
  if (
    !data || typeof data !== 'object' || ('hidden' in data && data.hidden) ||
    ('role' in data && data.role !== 'assistant') || 'toolCalls' in data || 'toolCallId' in data
  ) return;
  if ('type' in data) {
    if (data.type === 'text-delta' && 'text' in data && typeof data.text === 'string') return data.text;
  } else if ('content' in data && typeof data.content === 'string') return data.content;
  return undefined;
}

// Check across token boundaries, before forwarding any arguments/credential values. A host
// must still keep secrets out of model-visible context; arbitrary prose is not a security label.
const privateMarker =
  /<(?:tool_use|tool_call|parallel_tool_calls|function_call|invoke|think)|(?:bearer|basic)\s|\b(?:sk-|gsk-|xai-|gh[pousr]_|xox[baprs]-|AKIA|mlh1\.|AIza|eyJ[\w-]{8})|-----BEGIN /iu;
// A bare label is not a value. If a value follows, even in a later delta, fail closed.
// Bound whitespace before it can push the marker outside the rolling inspection window.
const assignment = /(?:api[-_]?key|authorization|password|secret|token)["']?(?:\s{16}|\s{0,15}[:=](?=\s{0,15}\S|\s{16}))/iu;

interface Replay {
  text: string;
  reason?: SessionBridgeNoticeReason;
  ended: boolean;
}

interface Feed {
  replay: Replay;
  listeners: Set<() => void>;
  release(): void;
  expire(): void;
}

function feedKey(status: SessionBridgeStatus, session: SessionBridgeSession): string {
  return JSON.stringify([session.conversationId, session.requestPeerId, status.requestId, status.runId]);
}

export function createBridgeStreams(runtime: Pick<MemeLoopRuntime, 'subscribeToUpdates'>) {
  const feeds = new Map<string, Feed>();
  let watching = 0;

  // A fast script can finish before sendMessage resolves. Buffer only bounded, projected
  // output until the durable handle identifies which run (if any) this admission owns.
  function capture(conversationId: string) {
    const subscribedAt = Date.now();
    const early = new Map<string, Replay>();
    const listeners = new Set<() => void>();
    let selected: string | undefined;
    let used = 0;
    let timer: ReturnType<typeof setTimeout>;
    let unsubscribe: (() => void) | undefined;
    function detach() {
      const stop = unsubscribe;
      unsubscribe = undefined;
      stop?.();
    }
    unsubscribe = runtime.subscribeToUpdates(conversationId, update => {
      if (
        update.conversationId !== conversationId || !('runId' in update) || !validBridgeId(update.runId) ||
        (selected && selected !== update.runId)
      ) return;
      const id = update.runId;
      if (!early.has(id) && early.size >= limits.retainedRuns) return;
      const replay: Replay = early.get(id) ?? { text: '', ended: false };
      early.set(id, replay);
      if (replay.ended) return;
      if (update.type === 'agent-done' || update.type === 'agent-error' || update.type === 'cancelled') {
        replay.ended = true;
        if (selected) detach();
      } else {
        if (replay.reason) return;
        const text = assistantText(update);
        if (!text) return;
        if (text.length > limits.textCodeUnits - used) {
          replay.reason = 'truncated';
        } else if (containsSecrets(replay.text.slice(-64) + text, { additionalValuePatterns: [privateMarker, assignment] })) {
          replay.reason = 'blocked';
        } else {
          used += text.length;
          replay.text += text;
        }
      }
      for (const notify of listeners) notify();
    });

    return {
      discardUnbound() {
        if (!selected) detach();
      },
      retain(status: SessionBridgeStatus, requestPeerId: string, startedAt?: number) {
        const key = feedKey(status, { conversationId, requestPeerId });
        if (feeds.has(key)) return; // Idempotent retry: keep the original capture.
        // A retry on another handler may have missed a private marker before subscribing.
        if (startedAt !== undefined && startedAt < subscribedAt) return;
        if (feeds.size >= limits.retainedRuns) {
          const idle = [...feeds.values()].find(feed => !feed.listeners.size);
          if (!idle) return;
          idle.expire();
        }
        const replay: Replay = early.get(status.runId) ?? {
          text: '',
          ended: false,
          // A retry of an already finished send must not look like a new, empty reply.
          reason: terminal(status.state) || early.size >= limits.retainedRuns ? 'replay-unavailable' : undefined,
        };
        early.clear();
        early.set(status.runId, replay);
        used = replay.text.length;
        selected = status.runId;
        if (replay.ended || terminal(status.state)) detach();
        const feed: Feed = {
          replay,
          listeners,
          release() {
            clearTimeout(timer);
            if (!listeners.size) {
              timer = setTimeout(() => {
                feed.expire();
              }, limits.reconnectMs);
              // A short-lived Node embedder need not stay alive just to discard idle replay data.
              if (typeof timer === 'object') timer.unref?.();
            }
          },
          expire() {
            clearTimeout(timer);
            feeds.delete(key);
            detach();
          },
        };
        feeds.set(key, feed);
        feed.release();
      },
    };
  }

  function watch(
    initial: SessionBridgeStatus,
    session: SessionBridgeSession,
    signal: AbortSignal,
    readStatus: () => Promise<SessionBridgeStatus | undefined>,
  ) {
    if (watching >= limits.streams) return;
    // A cold handler can still recover durable status, but cannot reconstruct missed tokens
    // (including private markers). Never resume in the middle of an unknown text stream.
    const feed = feeds.get(feedKey(initial, session));
    const { requestId, runId } = initial;
    const encoder = new TextEncoder();
    let offset = 0;
    let notified = false;
    let closed = false;
    let refreshing = false;
    let lastState: SessionBridgeStatus['state'] | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let poll: ReturnType<typeof setInterval>;
    let deadline: ReturnType<typeof setTimeout>;

    function close(cancelled?: true | Event) {
      if (closed) return;
      closed = true;
      watching--;
      clearInterval(poll);
      clearTimeout(deadline);
      signal.removeEventListener('abort', close);
      feed?.listeners.delete(onUpdate);
      feed?.release();
      if (cancelled !== true) controller.close();
    }
    function write(event: SessionBridgeUpdate) {
      controller.enqueue(encoder.encode(`${JSON.stringify({ requestId, runId, ...event })}\n`));
    }
    function flush() {
      if (closed) return;
      // Resolving a waiting read can synchronously re-enter pull() from enqueue().
      if (feed && offset < feed.replay.text.length) {
        const text = feed.replay.text.slice(offset);
        offset = feed.replay.text.length;
        write({ type: 'text', text });
      }
      const reason = feed ? feed.replay.reason : 'replay-unavailable';
      if (reason && !notified) {
        notified = true;
        write({ type: 'notice', reason });
      }
    }
    function report(status?: SessionBridgeStatus) {
      if (closed) return;
      if (!status) {
        close();
        return;
      }
      if (terminal(status.state)) flush();
      if (lastState !== status.state) write({ type: 'status', state: status.state });
      lastState = status.state;
      if (terminal(status.state)) close();
    }
    async function refresh() {
      if (closed || refreshing) return;
      refreshing = true;
      try {
        report(await readStatus());
      } catch {
        close();
      } finally {
        refreshing = false;
      }
    }
    function onUpdate() {
      if (feed?.replay.ended) void refresh();
      else if ((controller.desiredSize ?? 0) > 0) flush();
    }
    return new ReadableStream<Uint8Array>({
      start(output) {
        controller = output;
        watching++;
        feed?.listeners.add(onUpdate);
        feed?.release();
        signal.addEventListener('abort', close, { once: true });
        deadline = setTimeout(close, limits.streamMs);
        poll = setInterval(refresh, 1_000);
        report(initial);
        onUpdate();
      },
      pull: flush,
      cancel() {
        close(true);
      },
    });
  }

  return { capture, watch };
}
