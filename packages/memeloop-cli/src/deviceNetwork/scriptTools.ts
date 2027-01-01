import {
  createAgentDeviceRpcRequestId,
  createScriptToolsRpcHandler,
  resolveRegistryScriptTools,
  type ToolInvocationContext,
  type TrustedDeviceRecord,
  type WorkflowContext,
} from 'memeloop';
import type { ToolPermissionConfig } from '../config.js';

// Only this authenticated handler can issue a one-shot environment invocation.
// A worker-supplied runId, peerId or tool argument cannot mint it.
const issued = new WeakSet<ToolInvocationContext>();

export function consumeScriptDeviceInvocation(invocation: ToolInvocationContext) {
  return issued.delete(invocation);
}

interface CliScriptToolsOptions {
  context: WorkflowContext;
  getTrustedDevice(peerId: string): TrustedDeviceRecord | undefined;
  tools?: ToolPermissionConfig;
}

export function createCliScriptToolsRpcHandler(options: CliScriptToolsOptions) {
  return createScriptToolsRpcHandler({
    getTrustedDevice: id => options.getTrustedDevice(id),
    async resolveTools({ remotePeerId, conversationId, signal }) {
      const { allowlist, blocklist } = options.tools ?? {};
      const invocation = {
        conversationId: conversationId ?? `paired:${remotePeerId}`,
        toolCallId: createAgentDeviceRpcRequestId(),
        signal,
      };
      const tools = await resolveRegistryScriptTools({
        context: options.context,
        conversationId,
        invocation,
        permits: name => (!allowlist || allowlist.includes(name)) && !blocklist?.includes(name),
        check() {
          signal.throwIfAborted();
          const peer = options.getTrustedDevice(remotePeerId);
          if (peer?.peerId !== remotePeerId || peer.trustMode !== 'local-pairing' || peer.locallyUnpaired || peer.revokedAt !== undefined) {
            throw new Error('rpc_permission_denied');
          }
        },
      });
      if (!tools) return;
      return {
        ...tools,
        async call(name, arguments_, current) {
          issued.add(invocation);
          try {
            return await tools.call(name, arguments_, current);
          } finally {
            issued.delete(invocation);
          }
        },
      };
    },
  });
}
