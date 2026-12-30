import type { AgentRunStateStore } from '../runState.js';
import type { WorkflowContext } from '../types.js';
import { type AgentDeviceRpcSend, createAgentDeviceRpcRequestId } from './agentDeviceRpcClient.js';
import { createConversationToolChildBridge, createConversationToolsRpcClient } from './conversationToolsRpc.js';
import type { TrustedDeviceRecord } from './types.js';

export interface PairedConversationTools {
  /** Read current trust for this exact peer. Never enumerate or select a replacement. */
  getTrustedDevice(peerId: string): TrustedDeviceRecord | undefined;
  /** Send over the local pairing without attaching a cloud grant. */
  sendRpc: AgentDeviceRpcSend;
  withChildScope?: ReturnType<typeof createConversationToolChildBridge>['withChildScope'];
}

/** Create once per ordinary executor. Route only the child method to this same instance's childRpc. */
export function createPairedConversationToolsBridge(peers: PairedConversationTools): PairedConversationTools & ReturnType<typeof createConversationToolChildBridge> {
  return {
    getTrustedDevice: (peerId: string) => peers.getTrustedDevice(peerId),
    sendRpc: (...input: Parameters<AgentDeviceRpcSend>) => peers.sendRpc(...input),
    ...createConversationToolChildBridge(),
  };
}

/** Install on ordinary executors only, with the same durable store used to accept authenticated runs. */
export function createPairedConversationToolsResolver(
  runs: Pick<AgentRunStateStore, 'get'>,
  localPeerId: string,
  peers: PairedConversationTools,
) {
  async function runningOwner(conversationId: string, runId: string) {
    const run = await runs.get(runId);
    if (
      !run || run.runId !== runId || run.conversationId !== conversationId ||
      run.state !== 'running' || run.cancelRequestedAt !== undefined || run.finishedAt !== undefined ||
      !run.requestPeerId || run.requestPeerId === localPeerId
    ) return undefined;
    const record = peers.getTrustedDevice(run.requestPeerId);
    if (
      record?.trustMode !== 'local-pairing' || record.peerId !== run.requestPeerId ||
      record.revokedAt !== undefined || record.locallyUnpaired
    ) return undefined;
    return run.requestPeerId;
  }

  const resolveHooks: NonNullable<WorkflowContext['resolveWorkflowHookHandlers']> = async ({ conversationId, runId, points, signal }) => {
    if (!runId || !points.length) return [];
    const peerId = await runningOwner(conversationId, runId);
    if (!peerId) return [];
    const client = createConversationToolsRpcClient({ peerId, sendRpc: (...input) => peers.sendRpc(...input) });
    const catalog = await client.listHooks({ conversationId, runId }, signal);
    return catalog.filter(entry => points.includes(entry.point)).map(({ title, point, revision }) => ({
      id: title,
      point,
      async invoke(input, signal) {
        if (await runningOwner(conversationId, runId) !== peerId) throw new Error('conversation_tool_owner_unavailable');
        return client.invokeHook({
          conversationId,
          runId,
          name: title,
          callId: createAgentDeviceRpcRequestId(),
          expectedRevision: revision,
          args: { point, input },
        }, signal);
      },
    }));
  };
  const resolve: NonNullable<WorkflowContext['resolveConversationTools']> = async (conversationId, runId) => {
    if (!runId) return [];
    const peerId = await runningOwner(conversationId, runId);
    if (!peerId) return [];
    const client = createConversationToolsRpcClient({ peerId, sendRpc: (...input) => peers.sendRpc(...input) });
    const { tools, childCalls } = await client.discover({ conversationId, runId }, !!peers.withChildScope);
    if (!tools.length || await runningOwner(conversationId, runId) !== peerId) return [];
    return tools.map(({ name, description, guide, searchContext, parameters, revision, source }) => ({
      name,
      description,
      ...(source && { source }),
      ...(guide === undefined ? {} : { guide }),
      ...(searchContext === undefined ? {} : { searchContext }),
      parameters,
      async execute(arguments_, invocation) {
        invocation.signal?.throwIfAborted();
        if (
          invocation.conversationId !== conversationId || invocation.runId !== runId ||
          await runningOwner(conversationId, runId) !== peerId
        ) throw new Error('conversation_tool_owner_unavailable');
        const callId = invocation.toolCallId ?? createAgentDeviceRpcRequestId();
        const { parentCallId, tools, signal } = invocation;
        const call = {
          conversationId,
          runId,
          name,
          expectedRevision: revision,
          callId,
          args: arguments_,
          ...(parentCallId === undefined ? {} : { parentCallId }),
        };
        if (!childCalls || !tools || !peers.withChildScope) return client.execute(call, signal);
        return peers.withChildScope(
          { peerId, conversationId, runId, callId, tools, signal },
          async () => await runningOwner(conversationId, runId) === peerId,
          grant => client.execute(call, signal, grant),
        );
      },
    }));
  };
  return Object.assign(resolve, { resolveHooks });
}
