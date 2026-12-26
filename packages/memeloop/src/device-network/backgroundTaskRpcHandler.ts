import { isValidAgentRpcIdentifier } from './agentDeviceRpc.js';
import {
  BACKGROUND_TASK_RPC_LIMITS,
  BACKGROUND_TASK_RPC_METHOD,
  type BackgroundTaskRpcContext,
  type BackgroundTaskRpcHost,
  type BackgroundTaskRpcRequest,
  backgroundTaskRpcTarget,
  type BackgroundTaskRpcTransfer,
  projectBackgroundTaskRpcView,
} from './backgroundTaskRpc.js';
import type { DeviceConnectionGrant } from './types.js';

function deny(): never {
  throw new Error(`rpc_permission_denied:${BACKGROUND_TASK_RPC_METHOD}`);
}

export function backgroundTaskRpcContext(
  input: BackgroundTaskRpcRequest,
  localNodeId: string | undefined,
  remotePeerId: string,
  grant?: DeviceConnectionGrant,
  signal?: AbortSignal,
): BackgroundTaskRpcContext {
  if (
    !isValidAgentRpcIdentifier(remotePeerId) || localNodeId !== backgroundTaskRpcTarget(input) ||
    (grant && (grant.subjectPeerId !== remotePeerId || !grant.allowedPeerIds.includes(localNodeId)))
  ) deny();
  // A viewer may ask only the source to coordinate a move. The host must
  // authorize that viewer and the selected target against local session policy.
  if ('transferId' in input && input.action !== 'move' && remotePeerId !== input.fromNodeId) deny();
  return Object.freeze({ localNodeId, remotePeerId, action: input.action, signal });
}

/** Stable public errors only. Never forward a host exception containing command lines, environment or a manifest. */
async function invoke<T>(operation: () => Promise<T> | T, context: BackgroundTaskRpcContext): Promise<T> {
  context.signal?.throwIfAborted();
  try {
    return await operation();
  } catch (error) {
    context.signal?.throwIfAborted();
    if (
      error instanceof Error && [
        'background_task_revision_conflict',
        'background_task_not_found',
        'background_invalid_page',
        'background_handoff_in_progress',
        'background_version_conflict',
      ].includes(error.message)
    ) throw new Error(error.message);
    throw new Error('background_task_operation_failed');
  }
}

function unavailable(): never {
  throw new Error('background_task_host_unavailable');
}

export async function dispatchBackgroundTaskRpc(
  host: BackgroundTaskRpcHost | undefined,
  input: BackgroundTaskRpcRequest,
  context: BackgroundTaskRpcContext,
) {
  if (!host) unavailable();
  const { conversationId, requestId, action } = input;
  if ('ownerNodeId' in input) {
    const scope = { conversationId, ownerNodeId: input.ownerNodeId };
    switch (input.action) {
      case 'list': {
        if (!host.list) unavailable();
        const query = {
          ...scope,
          limit: input.limit ?? BACKGROUND_TASK_RPC_LIMITS.defaultPage,
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        };
        const page = await invoke(() => host.list!(query, context), context);
        if (!Array.isArray(page.items) || page.items.length > query.limit) {
          throw new Error('invalid_background_task_rpc');
        }
        return {
          ...scope,
          action,
          requestId,
          items: page.items.map(projectBackgroundTaskRpcView),
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        };
      }
      case 'get': {
        if (!host.get) unavailable();
        const key = { ...scope, taskId: input.taskId };
        const { task } = await invoke(() => host.get!({ ...key }, context), context);
        return { ...key, action, requestId, task: task === null ? null : projectBackgroundTaskRpcView(task) };
      }
      case 'cancel': {
        if (!host.cancel) unavailable();
        const key = { ...scope, taskId: input.taskId, expectedRevision: input.expectedRevision, operationId: input.operationId };
        const { task } = await invoke(() => host.cancel!({ ...key }, context), context);
        return { ...key, action, requestId, task: projectBackgroundTaskRpcView(task) };
      }
    }
  }
  const transfer: BackgroundTaskRpcTransfer = Object.freeze({
    conversationId,
    fromNodeId: input.fromNodeId,
    toNodeId: input.toNodeId,
    transferId: input.transferId,
  });
  if (!host.authorizeTransfer) deny();
  const authorized: unknown = await invoke(() => host.authorizeTransfer!(transfer, context), context);
  if (authorized !== true) deny();
  const receipt = { ...transfer, action, requestId };
  switch (input.action) {
    case 'preflight':
      if (!host.preflight || !host.accept || !host.commit) unavailable();
      await invoke(() => host.preflight!(transfer, context), context);
      return { ...receipt, acknowledged: true };
    case 'accept':
      if (!host.accept) unavailable();
      await invoke(() => host.accept!({ ...transfer, payload: input.payload }, context), context);
      return { ...receipt, acknowledged: true };
    case 'move':
    case 'commit':
      if (!host[input.action]) unavailable();
      await invoke(() => host[input.action]!(transfer, context), context);
      return { ...receipt, acknowledged: true };
  }
}
