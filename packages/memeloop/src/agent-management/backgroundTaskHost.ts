import type { BackgroundTaskRpcClient, BackgroundTaskRpcContext, BackgroundTaskRpcHost } from '../device-network/backgroundTaskRpc.js';
import type { BackgroundHandoff, BackgroundTaskService } from './backgroundTasks.js';

export interface BackgroundNodeOptions {
  service: BackgroundTaskService;
  nodeId: string;
  peer: (nodeId: string) => BackgroundTaskRpcClient;
  /** null: no local history yet; false: inactive; string: current execution node. */
  owner: (conversationId: string) => Promise<string | null | false>;
}

function sameRoute(previous: BackgroundHandoff, input: BackgroundHandoff) {
  return previous.conversationId === input.conversationId && previous.fromNodeId === input.fromNodeId && previous.toNodeId === input.toNodeId;
}

/** The viewing device never relays a manifest or attests that the old executor stopped. */
export function createBackgroundNode(options: BackgroundNodeOptions) {
  const { service, nodeId, peer, owner } = options;
  const moves = new Map<string, { to: string; promise: Promise<void> }>();
  async function authorized(input: BackgroundHandoff, context?: BackgroundTaskRpcContext) {
    const current = await owner(input.conversationId);
    if (current === false || input.fromNodeId === input.toNodeId) return false;
    const previous = await service.transferState(input.conversationId);
    if (previous && sameRoute(previous, input)) {
      if (previous.transferId === input.transferId) return true;
      // A viewer may retry with a fresh UI ID after ownership has synchronized.
      // Only the released source may translate it to the original persisted commit.
      if (context?.action === 'move' && previous.phase === 'released' && current === input.toNodeId) return true;
    }
    return current === input.fromNodeId || (current === null && input.toNodeId === nodeId);
  }

  /** Read-only probe. The actual accept still checks the entire manifest atomically. */
  async function preflight(input: BackgroundHandoff) {
    if (input.toNodeId !== nodeId) throw new Error('background_wrong_target');
    const previous = await service.transferState(input.conversationId);
    // A released ledger is retained as evidence. It is not active local work.
    if (previous?.phase === 'released' && previous.transferId !== input.transferId) return;
    if (previous) {
      if (
        sameRoute(previous, input) && previous.transferId === input.transferId &&
        (previous.phase === 'accepted' || previous.phase === 'activating' || previous.phase === 'committed')
      ) return;
      throw new Error('background_destination_busy');
    }
    await service.assertOwner(input.conversationId);
    const page = await service.list(input.conversationId, { limit: 1 });
    if (page.items.length) throw new Error('background_destination_busy');
  }

  async function move(input: BackgroundHandoff) {
    const { conversationId, fromNodeId, toNodeId } = input;
    if (fromNodeId !== nodeId) return peer(fromNodeId).move(input);
    const running = moves.get(conversationId);
    if (running) {
      if (running.to !== toNodeId) throw new Error('background_handoff_in_progress');
      return running.promise;
    }
    const operation = async () => {
      const existing = await service.transferState(conversationId);
      const retry = existing && sameRoute(existing, input);
      const transfer = { conversationId, fromNodeId, toNodeId, transferId: retry ? existing.transferId : input.transferId };
      if (!await authorized(transfer)) throw new Error('background_wrong_owner');
      try {
        const target = peer(toNodeId);
        if (!retry) {
          await target.preflight(transfer);
          if (!await authorized(transfer)) throw new Error('background_wrong_owner');
        }
        if (!retry || existing.phase !== 'released') {
          const payload = await service.prepare(transfer);
          await target.accept({ ...transfer, payload });
          await service.release(transfer);
        }
        await target.commit(transfer);
        await service.acknowledgeMove(transfer);
      } catch (error) {
        await service.retryMove(transfer);
        throw error;
      }
    };
    const promise = operation().finally(() => moves.delete(conversationId));
    moves.set(conversationId, { to: toNodeId, promise });
    return promise;
  }

  service.bindMove(move);
  const host: BackgroundTaskRpcHost = {
    authorizeTransfer: authorized,
    list: input => service.list(input.conversationId, input),
    get: async input => ({ task: await service.get(input.conversationId, input.taskId) }),
    cancel: async input => ({
      task: await service.cancel(input.conversationId, input.taskId, input.expectedRevision, input.operationId),
    }),
    move,
    preflight,
    accept: async ({ payload, ...handoff }) => service.accept(handoff, payload),
    commit: handoff => service.commit(handoff),
  };
  return { host, move };
}
