import { linkAbortSignals } from '../../agent-management/abortSignals.js';
import type { AgentDeviceRpcRunLogMessage } from '../../device-network/agentDeviceRpc.js';
import { type AgentDeviceRpcClient, createAgentDeviceRpcClient } from '../../device-network/agentDeviceRpcClient.js';
import { canonicalJsonBytes } from '../../encoding/canonicalJson.js';
import { waitForAbortable } from '../../loopAPI/agent-tool-loop/llmStream.js';
import { safeErrorFromUnknown } from '../../safeError.js';
import { confirmBackgroundStop, stopUnconfirmed, supportsAgentWorkload } from './agentLoopOutput.js';
import { type ChildRequest, type PreparedChild, prepareWorkload } from './spawnAgent.js';
import type { BuiltinToolContext } from './types.js';

const REMOTE_LOG_PAGE_SIZE = 50;
const REMOTE_LOG_BYTES = 256 * 1024;

class TerminalRemoteError extends Error {}

/** Only the run-scoped log can supply a conclusion. A live stream can include other turns and intermediate tool output. */
async function waitForRemoteReply(
  client: AgentDeviceRpcClient,
  conversationId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<AgentDeviceRpcRunLogMessage | undefined> {
  let reply: AgentDeviceRpcRunLogMessage | undefined;
  let cursor: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const response = await waitForAbortable(
      client.pullAgentRunLog({
        conversationId,
        runId,
        limit: REMOTE_LOG_PAGE_SIZE,
        maxBytes: REMOTE_LOG_BYTES,
        ...(cursor && { cursor }),
      }, { signal }),
      signal,
    );
    signal?.throwIfAborted();
    const status = response.runStatus;
    if (!status) throw new Error('remote_agent_run_not_found');
    if (status.runId !== runId || status.conversationId !== conversationId) throw new Error('remote_agent_run_identity_mismatch');
    if (status.state === 'failed') throw new TerminalRemoteError(status.error ? `remote_agent_run_failed:${status.error.code}` : 'remote_agent_run_failed');
    if (status.state === 'cancelled') throw new TerminalRemoteError('remote_agent_run_cancelled');
    if (response.hasMoreAfter && response.messages.length === 0) throw new Error('remote_agent_log_page_made_no_progress');
    if (response.hasMoreAfter && (!response.nextCursor || response.nextCursor === cursor)) throw new Error('remote_agent_log_cursor_did_not_advance');
    for (const message of response.messages) {
      canonicalJsonBytes(message, { maxBytes: REMOTE_LOG_BYTES, maxStringBytes: REMOTE_LOG_BYTES, maxStringCodeUnits: REMOTE_LOG_BYTES });
      if (message.role === 'assistant') reply = message;
      else if (message.role === 'tool' || message.role === 'user') reply = undefined;
    }
    if (response.nextCursor) cursor = response.nextCursor;
    if (response.hasMoreAfter) continue;
    if (status.state === 'completed') return reply;
    await abortableDelay(500, signal);
  }
}

function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(safeErrorFromUnknown(signal?.reason, { fallback: 'operation_aborted' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function prepareRemoteAgent(
  context: Partial<BuiltinToolContext>,
  request: ChildRequest,
  nodeId: string,
  background: boolean,
): Promise<PreparedChild> {
  const { operationSignal, orchestration } = context;
  operationSignal?.throwIfAborted();
  if (orchestration && await supportsAgentWorkload(orchestration, operationSignal)) {
    return prepareWorkload(context, request, background, nodeId);
  }
  if (!context.sendRpcToNode) throw new Error('Remote node RPC not configured (no sendRpcToNode)');
  const send = context.sendRpcToNode.bind(context);
  const client = createAgentDeviceRpcClient({
    peerId: nodeId,
    sendRpc: (peerId, method, parameters, options) => options?.signal ? send(peerId, method, parameters, { signal: options.signal }) : send(peerId, method, parameters),
  });
  const definitionId = request.profileId;
  // Reserve the child identity before registration, but do not create a remote resource on a duplicate receipt.
  const conversationId = background
    ? `spawn:${crypto.randomUUID()}`
    : (await client.createAgent({ definitionId }, { signal: operationSignal })).conversationId;
  return {
    conversationId,
    async execute(signal, _onStep, bindResource) {
      signal?.throwIfAborted();
      if (background) {
        const created = await client.createAgent({ definitionId, conversationId }, { signal });
        if (created.conversationId !== conversationId) throw new Error('remote_agent_conversation_identity_mismatch');
        signal?.throwIfAborted();
      }
      const prepared = client.prepareStartTurn({ kind: 'send', request: { conversationId, message: request.prompt } });
      let runId: string;
      try {
        ({ runId } = await waitForAbortable(client.startTurn(prepared, { signal }), signal));
      } catch (error) {
        // A failed transport may have lost the acknowledgement of a successfully dispatched turn.
        if (background) throw stopUnconfirmed(error);
        throw error;
      }
      const deadline = new AbortController();
      const linked = linkAbortSignals(deadline.signal, signal);
      const timeout = context.remoteAgentStreamTimeoutMs;
      const timer = timeout !== undefined && Number.isFinite(timeout)
        ? setTimeout(() => {
          deadline.abort(new Error('remote_agent_run_timeout'));
        }, timeout)
        : undefined;
      try {
        await bindResource?.(runId);
        const reply = await waitForRemoteReply(client, conversationId, runId, linked.signal);
        return {
          text: reply?.content.trim() || '(no text output)',
          conversationRef: { type: 'agent-run', runId, conversationId, nodeId, ...(reply && { messageId: reply.messageId }) },
        };
      } catch (error) {
        if (background && !(error instanceof TerminalRemoteError)) {
          await confirmBackgroundStop(async confirmation => {
            const { ok, status } = await client.cancel({ runId }, { signal: confirmation });
            return ok && status?.runId === runId && status.conversationId === conversationId && status.state === 'cancelled';
          });
        } else if (!background && linked.signal.aborted) {
          // A foreground caller can stop waiting immediately; only the service promises a confirmed stop.
          void client.cancel({ runId }).catch(() => undefined);
        }
        throw error;
      } finally {
        clearTimeout(timer);
        linked.cleanup();
      }
    },
  };
}
