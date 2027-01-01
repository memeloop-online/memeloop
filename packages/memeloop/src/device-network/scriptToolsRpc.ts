import type { ScriptDevices, ScriptToolDefinition, ScriptToolPage, ScriptTools, ScriptToolTree } from '../scripts.js';
import { toolCollisionKey } from '../tools/toolPolicy.js';
import { searchCatalog, treeBranch, treeRoots } from '../tools/toolScript/catalog.js';
import { describeScriptTool, findScriptTool, scriptToolParent, scriptToolSummary } from '../tools/toolScript/discovery.js';
import { assertAgentDeviceRpcRequestEnvelope, isValidAgentRpcIdentifier as identifier } from './agentDeviceRpc.js';
import { type AgentDeviceRpcSend, createAgentDeviceRpcRequestId } from './agentDeviceRpcClient.js';
import { hasOnlyKeys } from './libp2pEnvelope.js';
import type { Device, DeviceRpcHandler, DeviceRpcMethodRegistration, TrustedDeviceRecord } from './types.js';

export type { ScriptDevice, ScriptDevices, ScriptDeviceScope, ScriptToolApi, ScriptTools } from '../scripts.js';

export const SCRIPT_TOOLS_RPC_METHODS = {
  list: 'memeloop.scriptTools.list',
  describe: 'memeloop.scriptTools.describe',
  call: 'memeloop.scriptTools.call',
} as const;
const { list, describe, call } = SCRIPT_TOOLS_RPC_METHODS;
export function isScriptToolsRpcMethod(method: string): boolean {
  return method === list || method === describe || method === call;
}

interface Pairing {
  getTrustedDevice(peerId: string): TrustedDeviceRecord | undefined;
}

export interface ScriptToolsRpcContext {
  remotePeerId: string;
  /** A restriction hint, never proof of ownership or of a running turn. */
  conversationId?: string;
  signal: AbortSignal;
}

function paired(host: Pairing, id: string) {
  if (!identifier(id) || id === 'local') return false;
  const peer = host.getTrustedDevice(id);
  return peer?.peerId === id && peer.trustMode === 'local-pairing' && peer.revokedAt === undefined && !peer.locallyUnpaired;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function permittedName(name: unknown): name is string {
  return identifier(name) && toolCollisionKey(name) !== 'runToolScript';
}

type Request =
  & { requestId: string; conversationId?: string }
  & (
    | { method: typeof list }
    | { method: typeof describe; name: string }
    | { method: typeof call; name: string; args: Record<string, unknown> }
  );
function parse(method: string, input: unknown): Request {
  assertAgentDeviceRpcRequestEnvelope(input);
  if (!record(input) || input.version !== 1 || !identifier(input.requestId) || (input.conversationId !== undefined && !identifier(input.conversationId))) {
    throw new Error('invalid_script_tools_request');
  }
  const fields = ['version', 'requestId', 'conversationId'];
  const base = { requestId: input.requestId, conversationId: input.conversationId };
  if (method === list && hasOnlyKeys(input, fields)) return { ...base, method };
  if (permittedName(input.name)) {
    if (method === describe && hasOnlyKeys(input, [...fields, 'name'])) return { ...base, method, name: input.name };
    if (method === call && record(input.args) && hasOnlyKeys(input, [...fields, 'name', 'args'])) return { ...base, method, name: input.name, args: input.args };
  }
  throw new Error('invalid_script_tools_request');
}

function definition(value: unknown): ScriptToolDefinition {
  if (
    !record(value) || !permittedName(value.name) || (value.description !== undefined && typeof value.description !== 'string') ||
    (value.root !== undefined && typeof value.root !== 'string') || !hasOnlyKeys(value, ['name', 'description', 'root', 'source', 'parameters'])
  ) throw new Error('invalid_script_tools_response');
  const source = value.source;
  if (
    source !== undefined && (
      !record(source) || !identifier(source.tiddlerTitle) || typeof source.type !== 'string' || typeof source.origin !== 'string' ||
      !['Actions', 'DataSource', 'ai-tool', 'action', 'mjs'].includes(source.type) || !['shadow', 'override', 'local'].includes(source.origin) ||
      (source.pluginTitle !== undefined && !identifier(source.pluginTitle)) || (source.language !== undefined && !identifier(source.language)) ||
      !hasOnlyKeys(source, ['type', 'origin', 'tiddlerTitle', 'pluginTitle', 'language'])
    )
  ) throw new Error('invalid_script_tools_response');
  return value as unknown as ScriptToolDefinition;
}

/** Uses the direct pairing transport, never a Cloud grant or an automatic fallback/retry. */
export function createPairedScriptDevices(
  host: Pairing & {
    localNodeId: string;
    listDevices(signal: AbortSignal): readonly Pick<Device, 'peerId' | 'displayName' | 'platform'>[] | Promise<readonly Pick<Device, 'peerId' | 'displayName' | 'platform'>[]>;
    sendRpc: AgentDeviceRpcSend;
    permits?(name: string): boolean;
  },
): ScriptDevices {
  return {
    localNodeId: host.localNodeId,
    async list(signal, scope) {
      signal.throwIfAborted();
      await scope?.authorize?.(signal);
      const devices = await host.listDevices(signal);
      signal.throwIfAborted();
      const seen = new Set([host.localNodeId]);
      return devices.flatMap(({ peerId, displayName, platform }) => {
        if (seen.has(peerId) || !paired(host, peerId)) return [];
        seen.add(peerId);
        return [{ nodeId: peerId, local: false, displayName, platform }];
      });
    },
    on(nodeId, signal, scope) {
      const allowed = (name: string, arguments_?: Record<string, unknown>) =>
        permittedName(name) && (!host.permits || host.permits(name)) && (!scope || scope.allows(name, arguments_));
      const visible = (tool: ScriptToolDefinition) => {
        const parent = scriptToolParent(tool.source);
        return allowed(tool.name) && (!parent || allowed(parent));
      };
      async function send(method: string, fields: Record<string, unknown>) {
        signal.throwIfAborted();
        await scope?.authorize?.(signal);
        signal.throwIfAborted();
        if (nodeId === host.localNodeId || !paired(host, nodeId)) throw new Error('rpc_permission_denied');
        const requestId = createAgentDeviceRpcRequestId();
        const input = { version: 1, requestId, ...(scope && { conversationId: scope.conversationId }), ...fields };
        parse(method, input);
        const response = await host.sendRpc(nodeId, method, input, { signal });
        signal.throwIfAborted();
        if (!paired(host, nodeId)) throw new Error('rpc_permission_denied');
        assertAgentDeviceRpcRequestEnvelope(response);
        if (
          !record(response) || response.version !== 1 || response.requestId !== requestId || response.method !== method ||
          !Object.hasOwn(response, 'value') || !hasOnlyKeys(response, ['version', 'requestId', 'method', 'value'])
        ) throw new Error('invalid_script_tools_response');
        return response.value;
      }
      // Only short public entries cross this boundary. Rank and page *after*
      // applying the initiating conversation's exclusions, including root counts.
      async function catalog() {
        const rows = await send(list, {});
        if (!Array.isArray(rows)) throw new Error('invalid_script_tools_response');
        return rows.map(definition).filter(visible);
      }
      async function tree(root?: string, page?: ScriptToolPage) {
        const rows = await catalog();
        return root === undefined ? treeRoots(rows) : treeBranch(rows, root, page);
      }
      return {
        tree: tree as ScriptToolTree,
        async search(query, page) {
          return searchCatalog(await catalog(), query, page);
        },
        async describe(name) {
          if (!allowed(name)) throw new Error('rpc_permission_denied');
          const tool = definition(await send(describe, { name }));
          if (tool.name !== name || !visible(tool)) throw new Error('invalid_script_tools_response');
          return tool;
        },
        async call(name, arguments_ = {}) {
          signal.throwIfAborted();
          if (!paired(host, nodeId) || !record(arguments_) || !allowed(name, arguments_)) throw new Error('rpc_permission_denied');
          const parameters = scope?.prepareCall ? await scope.prepareCall(name, arguments_, signal) : arguments_;
          if (!allowed(name, parameters)) throw new Error('rpc_permission_denied');
          return send(call, { name, args: parameters });
        },
      };
    },
  };
}

export const SCRIPT_TOOLS_RPC_REGISTRATIONS: DeviceRpcMethodRegistration[] = Object.values(SCRIPT_TOOLS_RPC_METHODS).map(method => ({
  method,
  assertParameters(parameters) {
    parse(method, parameters);
  },
}));

/** A paired device gets a fresh host-authorized view, never the raw registry or another script gateway. */
export function createScriptToolsRpcHandler(
  host: Pairing & {
    resolveTools(context: ScriptToolsRpcContext): ScriptTools | undefined | Promise<ScriptTools | undefined>;
  },
): DeviceRpcHandler {
  return async ({ method, parameters, remotePeerId, presentedGrant, signal = new AbortController().signal }) => {
    const check = () => {
      signal.throwIfAborted();
      if (presentedGrant !== undefined || !paired(host, remotePeerId)) throw new Error('rpc_permission_denied');
    };
    check();
    const request = parse(method, parameters);
    const tools = await host.resolveTools({ remotePeerId, conversationId: request.conversationId, signal });
    check();
    if (!tools) throw new Error('rpc_permission_denied');
    let value: unknown;
    if (request.method !== list) {
      const tool = findScriptTool(tools, request.name);
      if (!tool) throw new Error('rpc_permission_denied');
      check();
      value = request.method === call ? await tools.call(request.name, request.args, signal) : await describeScriptTool(tools, tool, signal);
    } else {
      value = tools.list().filter(tool => permittedName(tool.name)).map(tool => ({
        ...scriptToolSummary(tool),
        ...(tool.root && { root: tool.root }),
      }));
    }
    check();
    const response = { version: 1, requestId: request.requestId, method, value: value ?? null };
    assertAgentDeviceRpcRequestEnvelope(response);
    return response;
  };
}
