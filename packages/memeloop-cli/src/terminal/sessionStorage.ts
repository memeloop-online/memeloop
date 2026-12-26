import { createLocalMessageDraft, type FullAgentStorage } from 'memeloop';

import type { ITerminalSessionManager } from './sessionManager.js';
import type { TerminalOutputChunk, TerminalSessionReceipt, TerminalSessionSink } from './types.js';

/** Stable, redacted error surfaced when terminal output cannot be persisted. */
export class TerminalOutputPersistenceError extends Error {
  readonly code = 'TERMINAL_OUTPUT_PERSISTENCE_FAILED';
  readonly sessionId: string;
  readonly seq: number;

  constructor(chunk: Pick<TerminalOutputChunk, 'sessionId' | 'seq'>, cause?: unknown) {
    super(`terminal output persistence failed for ${chunk.sessionId}#${chunk.seq}`, { cause });
    this.name = 'TerminalOutputPersistenceError';
    this.sessionId = chunk.sessionId;
    this.seq = chunk.seq;
  }
}

export class TerminalReceiptPersistenceError extends Error {
  readonly code = 'TERMINAL_RECEIPT_PERSISTENCE_FAILED';
  constructor(readonly sessionId: string, cause?: unknown) {
    super(`Terminal receipt persistence failed for ${sessionId}`, { cause });
    this.name = 'TerminalReceiptPersistenceError';
  }
}

async function appendChunk(storage: FullAgentStorage, originNodeId: string, terminalCid: string, chunk: TerminalOutputChunk) {
  const text = `[${chunk.stream}] ${chunk.data}`;
  try {
    await storage.appendLocalEvent(createLocalMessageDraft({
      messageId: `${chunk.sessionId}-out-${chunk.seq}`,
      turnId: `terminal-turn:${chunk.sessionId}`,
      conversationId: terminalCid,
      originNodeId,
      timestamp: chunk.ts,
      role: 'tool',
      content: text,
      parts: [{ type: 'tool-result', toolName: 'terminal', result: text, isError: chunk.stream === 'stderr' }],
    }));
  } catch (error) {
    throw new TerminalOutputPersistenceError(chunk, error);
  }
}

export async function prepareTerminalSessionStorage(
  storage: FullAgentStorage,
  originNodeId: string,
  sessionId: string,
): Promise<{ terminalCid: string } & TerminalSessionSink> {
  const terminalCid = `terminal:${sessionId}`;
  if (!originNodeId.trim()) throw new Error('Terminal persistence requires a stable originNodeId');
  try {
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: `metadata:create:${terminalCid}`,
      conversationId: terminalCid,
      originNodeId,
      timestamp: Date.now(),
      patch: {
        title: `Terminal ${sessionId.slice(0, 8)}`,
        definitionId: 'memeloop:terminal-session',
        isUserInitiated: false,
      },
    });
  } catch (error) {
    throw new TerminalReceiptPersistenceError(sessionId, error);
  }
  return {
    terminalCid,
    append: chunk => appendChunk(storage, originNodeId, terminalCid, chunk),
    async finish(receipt) {
      // A separate, point-readable receipt belongs only to the terminal log.
      // Never append a second tool result to the invoking conversation.
      try {
        const content = JSON.stringify(receipt);
        await storage.appendLocalEvent(createLocalMessageDraft({
          messageId: `term-done-${sessionId}`,
          turnId: `terminal-turn:${sessionId}`,
          conversationId: terminalCid,
          originNodeId,
          timestamp: receipt.exitedAt,
          role: 'tool',
          hidden: true,
          content,
          parts: [{ type: 'tool-result', toolName: 'terminal', result: content }],
          contentType: 'application/json',
        }));
      } catch (error) {
        throw new TerminalReceiptPersistenceError(sessionId, error);
      }
    },
  };
}

/** Missing or corrupt evidence is not permission to run the command again. */
export async function readTerminalSessionReceipt(storage: FullAgentStorage, sessionId: string): Promise<TerminalSessionReceipt | undefined> {
  const conversationId = `terminal:${sessionId}`;
  const messageId = `term-done-${sessionId}`;
  const message = storage.getMessageById
    ? await storage.getMessageById(conversationId, messageId)
    : await storage.getFullContentMessagePage(conversationId, {
      direction: 'backward',
      limit: 1,
      maxBytes: 256 * 1024,
    }).then(page => page.reset ? undefined : page.items[0]);
  if (message?.messageId !== messageId || message.role !== 'tool' || !message.content) return;
  try {
    const receipt = JSON.parse(message.content) as TerminalSessionReceipt;
    // Never treat a stop request or a legacy diagnostic as tree-exit proof.
    if (receipt?.errorCode === 'background_stop_unconfirmed' || receipt?.errorCode === 'TERMINAL_STOP_UNCONFIRMED') return;
    if (
      receipt?.sessionId === sessionId && ['exited', 'killed', 'failed'].includes(receipt.status) &&
      (Number.isInteger(receipt.exitCode) || (receipt.status !== 'exited' && receipt.exitCode === null)) &&
      Number.isSafeInteger(receipt.lastSeq) && receipt.lastSeq >= 0 &&
      Number.isFinite(receipt.exitedAt) && Number.isFinite(receipt.startedAt) &&
      typeof receipt.truncatedOutput === 'string' &&
      (receipt.timedOut === undefined || typeof receipt.timedOut === 'boolean') &&
      (receipt.errorCode === undefined || typeof receipt.errorCode === 'string') &&
      (receipt.signal === undefined || typeof receipt.signal === 'string')
    ) {
      if (typeof receipt.outputComplete === 'boolean') return receipt;
      // An older explicit exit is still evidence of the exit code, but not
      // of a fully persisted transcript. Do not infer success or replay it.
      if (receipt.status === 'exited' && receipt.outputComplete === undefined) return { ...receipt, outputComplete: false };
    }
  } catch { /* Malformed receipt: unknown outcome. */ }
  return undefined;
}

/** Legacy observer adapter. New sessions should use the manager-owned sink. */
export function wireTerminalOutputToStorage(
  storage: FullAgentStorage,
  originNodeId: string,
  terminalCid: string,
  sessionId: string,
  manager: Pick<ITerminalSessionManager, 'onOutput'>,
  onChunk?: (chunk: TerminalOutputChunk) => void,
): { persistQueue: Promise<void>; unsubOutput: () => void } {
  const result: { persistQueue: Promise<void>; unsubOutput: () => void } = {
    persistQueue: Promise.resolve(),
    unsubOutput: () => undefined,
  };
  result.unsubOutput = manager.onOutput((chunk) => {
    if (chunk.sessionId !== sessionId) return;
    onChunk?.(chunk);
    result.persistQueue = result.persistQueue.then(() => appendChunk(storage, originNodeId, terminalCid, chunk));
    void result.persistQueue.catch(() => {/* observed separately by callers draining the queue */});
  });
  return result;
}
