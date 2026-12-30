import type { ScriptToolDefinition, ScriptTools, ScriptToolSource } from '../scripts.js';
import { describeScriptTool, findScriptTool, scriptToolSource, scriptToolSummary } from '../tools/toolScript/discovery.js';
import { AGENT_DEVICE_RPC_LIMITS, assertAgentDeviceRpcRequestEnvelope } from './agentDeviceRpc.js';
import { type AgentDeviceRpcSend, createAgentDeviceRpcRequestId } from './agentDeviceRpcClient.js';
import { hasOnlyKeys } from './libp2pEnvelope.js';
import type { DeviceRpcHandler, DeviceRpcMethodRegistration } from './types.js';

export const CONVERSATION_TOOLS_RPC_METHODS = {
  list: 'memeloop.conversationTools.list',
  listScoped: 'memeloop.conversationTools.listScoped',
  execute: 'memeloop.conversationTools.execute',
  child: 'memeloop.conversationTools.child',
  listHooks: 'memeloop.workflowHooks.list',
  invokeHook: 'memeloop.workflowHooks.invoke',
} as const;

type Method = typeof CONVERSATION_TOOLS_RPC_METHODS[keyof typeof CONVERSATION_TOOLS_RPC_METHODS];
const methods: ReadonlySet<string> = new Set(Object.values(CONVERSATION_TOOLS_RPC_METHODS));

export function isConversationToolsRpcMethod(method: string): method is Method {
  return methods.has(method);
}

export interface ConversationToolDescriptor {
  name: string;
  description: string;
  source?: ScriptToolSource;
  guide?: string;
  searchContext?: string;
  parameters: Record<string, unknown>;
  revision: string;
}

export interface ConversationHookDescriptor {
  title: string;
  point: string;
  revision: string;
}

interface Scope {
  conversationId: string;
  runId: string;
}

export interface ConversationToolRpcCall extends Scope {
  name: string;
  expectedRevision: string;
  callId: string;
  parentCallId?: string;
  args: Record<string, unknown>;
}

interface ChildGrant {
  capabilityId: string;
  catalog: ReturnType<ScriptTools['list']>;
}

// A lookup is a separate read-only request. Omitting args also makes legacy
// executors reject it before dispatch instead of treating it as an invocation.
type ChildOperation = { operation: 'lookup' } | { args: Record<string, unknown> };

type ChildCall = Scope & ChildOperation & {
  parentCallId: string;
  capabilityId: string;
  callId: string;
  name: string;
};

export interface ConversationToolsRpcContext extends Scope {
  remotePeerId: string;
  signal?: AbortSignal;
}

export interface ConversationToolsRpcHost {
  /** Opt in to scoped callbacks. Only the authenticated executor can receive them. */
  sendRpc?: AgentDeviceRpcSend;
  /** Check active local pairing and the caller's right to this conversation on every request. */
  authorize(context: ConversationToolsRpcContext): boolean | Promise<boolean>;
  list(context: ConversationToolsRpcContext): Promise<readonly ConversationToolDescriptor[]>;
  listHooks?(context: ConversationToolsRpcContext): Promise<readonly ConversationHookDescriptor[]>;
  invokeHook?(call: ConversationToolsRpcContext & ConversationToolRpcCall): Promise<unknown>;
  /**
   * Deduplicate by peer, conversation, run and call ID after authorization.
   * Reserve rpc_permission_denied and rpc_resource_not_found for definite rejections before effects.
   */
  execute(context: ConversationToolsRpcContext & ConversationToolRpcCall & { tools?: ScriptTools }): Promise<unknown>;
}

type ExecutionRejection = 'rpc_permission_denied' | 'rpc_resource_not_found' | 'device_not_trusted' | 'rpc_method_not_found';

/** Neither outcome authorizes automatic retry. An unknown outcome may already have changed the Wiki. */
export class ConversationToolExecutionError extends Error {
  readonly outcome: 'rejected' | 'unknown';

  constructor(readonly callId: string, readonly code: ExecutionRejection | 'conversation_tool_outcome_unknown', cause: unknown) {
    const unknown = code === 'conversation_tool_outcome_unknown';
    super(unknown ? `${code}:${callId}. Check the owner before retrying.` : code, { cause });
    this.name = 'ConversationToolExecutionError';
    this.outcome = unknown ? 'unknown' : 'rejected';
  }
}

function isOwnerRejection(code: string): code is 'rpc_permission_denied' | 'rpc_resource_not_found' {
  return code === 'rpc_permission_denied' || code === 'rpc_resource_not_found';
}

async function executeOnOwner(host: ConversationToolsRpcHost, call: ConversationToolsRpcContext & ConversationToolRpcCall, grant?: ChildGrant) {
  const lifetime = new AbortController();
  try {
    if (!grant) return await host.execute(call) ?? null;
    if (!host.sendRpc) throw new Error('rpc_permission_denied');
    const tools = ownerTools(call, grant, (...input) => host.sendRpc!(...input), lifetime.signal);
    return await host.execute({ ...call, tools }) ?? null;
  } catch (error) {
    call.signal?.throwIfAborted();
    if (error instanceof Error && isOwnerRejection(error.message)) throw error;
    // The transport truncates error messages at ':'. Do not turn arbitrary tool errors
    // (including lookalike prefixes) into a public pre-execution rejection.
    throw new Error('rpc_handler_failed', { cause: error });
  } finally {
    lifetime.abort();
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= AGENT_DEVICE_RPC_LIMITS.identifierCharacters &&
    value.trim().length > 0 && value.trim() === value && !/[\p{Cc}]/u.test(value);
}

function validSource(value: unknown): value is ScriptToolSource | undefined {
  return value === undefined || (record(value) && hasOnlyKeys(value, ['type', 'origin', 'pluginTitle', 'tiddlerTitle', 'language']) &&
    (value.language === undefined || (typeof value.language === 'string' && value.language.trim().length > 0)) &&
    typeof value.type === 'string' && ['Actions', 'DataSource', 'ai-tool', 'action', 'mjs'].includes(value.type) &&
    typeof value.tiddlerTitle === 'string' && value.tiddlerTitle.length > 0 &&
    (value.origin === 'local'
      ? value.pluginTitle === undefined
      : (value.origin === 'shadow' || value.origin === 'override') && typeof value.pluginTitle === 'string'));
}

function isChildDefinition(value: unknown): value is ScriptToolDefinition {
  return record(value) && identifier(value.name) && (value.description === undefined || typeof value.description === 'string') &&
    validSource(value.source) && hasOnlyKeys(value, ['name', 'description', 'parameters', 'source']);
}

function childGrant(value: unknown): ChildGrant {
  if (!record(value) || !identifier(value.capabilityId) || !Array.isArray(value.catalog) || !hasOnlyKeys(value, ['capabilityId', 'catalog'])) {
    throw new Error('invalid_rpc_params');
  }
  for (const item of value.catalog as unknown[]) {
    if (!isChildDefinition(item)) throw new Error('invalid_rpc_params');
  }
  return { capabilityId: value.capabilityId, catalog: value.catalog };
}

function parseChild(value: unknown): ChildCall {
  if (
    !record(value) || value.version !== 1 || !identifier(value.conversationId) || !identifier(value.runId) ||
    !identifier(value.parentCallId) || !identifier(value.capabilityId) || !identifier(value.callId) || !identifier(value.name)
  ) throw new Error('invalid_rpc_params');
  const { conversationId, runId, parentCallId, capabilityId, callId, name, args } = value;
  const scope = { conversationId, runId, parentCallId, capabilityId, callId, name };
  const keys = ['version', 'conversationId', 'runId', 'parentCallId', 'capabilityId', 'callId', 'name'];
  if (value.operation === 'lookup' && hasOnlyKeys(value, [...keys, 'operation'])) return { ...scope, operation: 'lookup' };
  if (record(args) && hasOnlyKeys(value, [...keys, 'args'])) return { ...scope, args };
  throw new Error('invalid_rpc_params');
}

function parseRequest(method: string, value: unknown): Scope | (ConversationToolRpcCall & { children?: ChildGrant }) {
  if (!isConversationToolsRpcMethod(method)) throw new Error(`rpc_method_not_found:${method}`);
  if (method === CONVERSATION_TOOLS_RPC_METHODS.child) throw new Error('rpc_permission_denied');
  if (!record(value) || value.version !== 1 || !identifier(value.conversationId) || !identifier(value.runId)) {
    throw new Error('invalid_rpc_params');
  }
  const scope = { conversationId: value.conversationId, runId: value.runId };
  const hook = method === CONVERSATION_TOOLS_RPC_METHODS.invokeHook;
  if (!hook && method !== CONVERSATION_TOOLS_RPC_METHODS.execute) {
    if (!hasOnlyKeys(value, ['version', 'conversationId', 'runId'])) throw new Error('invalid_rpc_params');
    return scope;
  }
  const { name, expectedRevision, callId, parentCallId, args } = value;
  if (
    hook && (parentCallId !== undefined || value.children !== undefined || !record(args) ||
      !identifier(args.point) || !Object.hasOwn(args, 'input') || !hasOnlyKeys(args, ['point', 'input']))
  ) throw new Error('invalid_rpc_params');
  if (
    !identifier(name) || !identifier(expectedRevision) || !identifier(callId) || !record(args) ||
    (parentCallId !== undefined && !identifier(parentCallId)) ||
    !hasOnlyKeys(value, ['version', 'conversationId', 'runId', 'name', 'expectedRevision', 'callId', 'parentCallId', 'args', 'children'])
  ) throw new Error('invalid_rpc_params');
  const children = value.children === undefined ? undefined : childGrant(value.children);
  return { ...scope, name, expectedRevision, callId, ...(parentCallId === undefined ? {} : { parentCallId }), args, children };
}

export const CONVERSATION_TOOLS_RPC_REGISTRATIONS: readonly DeviceRpcMethodRegistration[] = Object.values(CONVERSATION_TOOLS_RPC_METHODS).map(method => ({
  method,
  assertParameters(value) {
    if (method === CONVERSATION_TOOLS_RPC_METHODS.child) parseChild(value);
    else parseRequest(method, value);
  },
}));

function descriptors(value: unknown): ConversationToolDescriptor[] {
  if (!Array.isArray(value)) throw new Error('invalid_conversation_tool_catalog');
  const names = new Set<string>();
  return value.map((item: unknown) => {
    if (
      !record(item) || !identifier(item.name) || !identifier(item.revision) ||
      typeof item.description !== 'string' || !record(item.parameters) ||
      (item.guide !== undefined && typeof item.guide !== 'string') ||
      (item.searchContext !== undefined && typeof item.searchContext !== 'string') ||
      !validSource(item.source) || !hasOnlyKeys(item, ['name', 'description', 'parameters', 'revision', 'guide', 'searchContext', 'source']) || names.has(item.name)
    ) throw new Error('invalid_conversation_tool_catalog');
    names.add(item.name);
    return {
      name: item.name,
      description: item.description,
      parameters: item.parameters,
      revision: item.revision,
      ...scriptToolSource(item.source),
      ...(item.guide === undefined ? {} : { guide: item.guide }),
      ...(item.searchContext === undefined ? {} : { searchContext: item.searchContext }),
    };
  });
}

function hookDescriptors(value: unknown): ConversationHookDescriptor[] {
  if (!Array.isArray(value)) throw new Error('invalid_workflow_hook_catalog');
  const titles = new Set<string>();
  return value.map((item: unknown) => {
    if (
      !record(item) || !identifier(item.title) || !identifier(item.point) || !identifier(item.revision) ||
      !hasOnlyKeys(item, ['title', 'point', 'revision']) || titles.has(item.title)
    ) throw new Error('invalid_workflow_hook_catalog');
    titles.add(item.title);
    return { title: item.title, point: item.point, revision: item.revision };
  });
}

/** Plugs into an authenticated DeviceRpcHandler. Never accept caller identity or grant scope from the payload. */
export function createConversationToolsRpcHandler(host: ConversationToolsRpcHost): DeviceRpcHandler {
  return async ({ method, remotePeerId, presentedGrant, parameters, signal }) => {
    signal?.throwIfAborted();
    if (presentedGrant !== undefined || !identifier(remotePeerId)) throw new Error('rpc_permission_denied');
    assertAgentDeviceRpcRequestEnvelope(parameters);
    const request = parseRequest(method, parameters);
    const scope = { conversationId: request.conversationId, runId: request.runId };
    const context = { ...scope, remotePeerId, signal };
    const allowed: unknown = await host.authorize(context);
    if (allowed !== true) throw new Error('rpc_permission_denied');
    signal?.throwIfAborted();
    if (method === CONVERSATION_TOOLS_RPC_METHODS.listHooks) {
      const response = { version: 1, ...scope, hooks: hookDescriptors(await host.listHooks?.(context) ?? []) };
      signal?.throwIfAborted();
      assertAgentDeviceRpcRequestEnvelope(response);
      return response;
    }
    if ('callId' in request) {
      const { children, ...call } = request;
      let result: unknown;
      if (method === CONVERSATION_TOOLS_RPC_METHODS.invokeHook) {
        if (!host.invokeHook) throw new Error('rpc_method_not_found');
        result = await host.invokeHook({ ...context, ...call });
      } else {
        result = await executeOnOwner(host, { ...context, ...call }, children);
      }
      const response = {
        version: 1,
        ...scope,
        name: request.name,
        expectedRevision: request.expectedRevision,
        callId: request.callId,
        result,
      };
      signal?.throwIfAborted();
      assertAgentDeviceRpcRequestEnvelope(response);
      return response;
    }
    const response = {
      version: 1,
      ...scope,
      tools: descriptors(await host.list(context)),
      ...(method === CONVERSATION_TOOLS_RPC_METHODS.listScoped ? { childCalls: !!host.sendRpc } : {}),
    };
    signal?.throwIfAborted();
    assertAgentDeviceRpcRequestEnvelope(response);
    return response;
  };
}

function assertResponse(value: unknown, scope: Scope): asserts value is Record<string, unknown> {
  assertAgentDeviceRpcRequestEnvelope(value);
  if (!record(value) || value.version !== 1 || value.conversationId !== scope.conversationId || value.runId !== scope.runId) {
    throw new Error('invalid_conversation_tool_response');
  }
}

// Native hosts may lack AbortSignal.any. Always detach listeners when the RPC settles.
async function linkedCall<T>(signals: (AbortSignal | undefined)[], run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => {
    controller.abort();
  };
  for (const signal of signals) signal?.throwIfAborted();
  for (const signal of signals) signal?.addEventListener('abort', abort, { once: true });
  try {
    const result = await run(controller.signal);
    controller.signal.throwIfAborted();
    return result;
  } finally {
    for (const signal of signals) signal?.removeEventListener('abort', abort);
  }
}

function ownerTools(parent: ConversationToolsRpcContext & ConversationToolRpcCall, grant: ChildGrant, send: AgentDeviceRpcSend, lifetime: AbortSignal): ScriptTools {
  const { conversationId, runId, callId: parentCallId } = parent;
  const catalog = new Map(grant.catalog.map(tool => [tool.name, tool]));
  const requestChild = (name: string, operation: ChildOperation, signal: AbortSignal) => {
    if (!catalog.has(name)) throw new Error('conversation_tool_child_unavailable');
    const callId = createAgentDeviceRpcRequestId();
    const request = { version: 1, conversationId, runId, parentCallId, capabilityId: grant.capabilityId, callId, name, ...operation };
    assertAgentDeviceRpcRequestEnvelope(request);
    parseChild(request);
    return linkedCall([lifetime, parent.signal, signal], async linked => {
      try {
        const response = await send(parent.remotePeerId, CONVERSATION_TOOLS_RPC_METHODS.child, request, { signal: linked });
        assertResponse(response, request);
        const field = 'operation' in operation ? 'definition' : 'result';
        if (
          response.parentCallId !== parentCallId || response.callId !== callId || response.name !== name || !Object.hasOwn(response, field) ||
          !hasOnlyKeys(response, ['version', 'conversationId', 'runId', 'parentCallId', 'callId', 'name', field])
        ) throw new Error('invalid_conversation_tool_response');
        return response[field];
      } catch {
        linked.throwIfAborted();
        // A child refusal is not proof that the outer script had no effects.
        throw new Error('conversation_tool_child_failed');
      }
    });
  };
  return {
    list() {
      lifetime.throwIfAborted();
      parent.signal?.throwIfAborted();
      return grant.catalog.map(scriptToolSummary);
    },
    get(name) {
      lifetime.throwIfAborted();
      parent.signal?.throwIfAborted();
      const entry = catalog.get(name);
      return entry && scriptToolSummary(entry);
    },
    async describe(name, signal) {
      lifetime.throwIfAborted();
      parent.signal?.throwIfAborted();
      signal.throwIfAborted();
      const entry = catalog.get(name);
      if (!entry) return undefined;
      // Older executors included schemas inline and don't support lookup.
      if (entry.parameters !== undefined) return structuredClone(entry);
      const definition = await requestChild(name, { operation: 'lookup' }, signal);
      if (!isChildDefinition(definition) || definition.name !== name) throw new Error('invalid_conversation_tool_response');
      return definition;
    },
    async call(name, arguments_, signal) {
      return requestChild(name, { args: arguments_ }, signal);
    },
  };
}

/** One table per executor. Never expose registry dispatch, caller-chosen history IDs or source execution. */
export function createConversationToolChildBridge() {
  type Dispatch = (call: ChildCall & ConversationToolsRpcContext) => Promise<unknown>;
  const active = new Map<string, Dispatch>();
  const childRpc: DeviceRpcHandler = async ({ method, parameters, remotePeerId, signal, presentedGrant }) => {
    if (method !== CONVERSATION_TOOLS_RPC_METHODS.child || presentedGrant !== undefined) throw new Error('rpc_permission_denied');
    signal?.throwIfAborted();
    assertAgentDeviceRpcRequestEnvelope(parameters);
    const call = parseChild(parameters);
    const dispatch = active.get(call.capabilityId);
    if (!dispatch) throw new Error('rpc_permission_denied');
    const { conversationId, runId, parentCallId, name, callId } = call;
    const result = await dispatch({ ...call, remotePeerId, signal }) ?? null;
    const response = { version: 1, conversationId, runId, parentCallId, name, callId, ...('operation' in call ? { definition: result } : { result }) };
    assertAgentDeviceRpcRequestEnvelope(response);
    return response;
  };
  async function withChildScope(
    parent: Scope & { peerId: string; callId: string; tools: ScriptTools; signal?: AbortSignal },
    authorized: () => Promise<boolean>,
    execute: (grant: ChildGrant) => Promise<unknown>,
  ) {
    parent.signal?.throwIfAborted();
    const catalog = parent.tools.list()
      .filter(tool => tool.name !== 'run-tool-script')
      .map(scriptToolSummary);
    const names = new Set(catalog.map(tool => tool.name));
    const capabilityId = createAgentDeviceRpcRequestId();
    const consumed = new Set<string>();
    const lifetime = new AbortController();
    const close = () => {
      active.delete(capabilityId);
      lifetime.abort();
    };
    active.set(capabilityId, async call => {
      if (
        call.remotePeerId !== parent.peerId || call.conversationId !== parent.conversationId || call.runId !== parent.runId ||
        call.parentCallId !== parent.callId || !names.has(call.name) || !await authorized() ||
        lifetime.signal.aborted || consumed.has(call.callId) || consumed.size >= 1024
      ) throw new Error('rpc_permission_denied');
      // Claim synchronously after the last await; never evict IDs while the scope is live.
      consumed.add(call.callId);
      return linkedCall([lifetime.signal, call.signal], signal => {
        const tool = findScriptTool(parent.tools, call.name);
        if (!tool) throw new Error('rpc_permission_denied');
        if ('operation' in call) return describeScriptTool(parent.tools, tool, signal);
        return parent.tools.call(call.name, call.args, signal);
      });
    });
    parent.signal?.addEventListener('abort', close, { once: true });
    try {
      return await execute({ capabilityId, catalog });
    } finally {
      close();
      parent.signal?.removeEventListener('abort', close);
    }
  }
  return { childRpc, withChildScope };
}

/** Bound to one host-selected owner. Execution is never retried, including on a lost acknowledgement. */
export function createConversationToolsRpcClient({ peerId, sendRpc }: { peerId: string; sendRpc: AgentDeviceRpcSend }) {
  const { list, listScoped, execute, listHooks, invokeHook } = CONVERSATION_TOOLS_RPC_METHODS;
  async function discover(scope: Scope, scoped: boolean, signal?: AbortSignal): Promise<{ tools: readonly ConversationToolDescriptor[]; childCalls: boolean }> {
    signal?.throwIfAborted();
    const method = scoped ? listScoped : list;
    const request = { ...scope, version: 1 };
    parseRequest(method, request);
    let response: unknown;
    try {
      response = await sendRpc(peerId, method, request, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      // Only negotiate via read-only discovery. Never downgrade or retry an execution.
      if (error instanceof Error && (error.message === 'rpc_method_not_found' || error.message === `rpc_method_not_found:${method}`)) {
        return scoped ? discover(scope, false, signal) : { tools: [], childCalls: false };
      }
      throw error;
    }
    signal?.throwIfAborted();
    assertResponse(response, scope);
    const keys = ['version', 'conversationId', 'runId', 'tools'];
    if (scoped) keys.push('childCalls');
    if (!hasOnlyKeys(response, keys) || (scoped && typeof response.childCalls !== 'boolean')) throw new Error('invalid_conversation_tool_response');
    return { tools: descriptors(response.tools), childCalls: scoped && response.childCalls === true };
  }
  const invoke = async (method: typeof execute | typeof invokeHook, call: ConversationToolRpcCall, signal?: AbortSignal, children?: ChildGrant): Promise<unknown> => {
    signal?.throwIfAborted();
    const request = { ...call, version: 1, ...(children ? { children } : {}) };
    assertAgentDeviceRpcRequestEnvelope(request);
    parseRequest(method, request);
    try {
      const response = await sendRpc(peerId, method, request, { signal });
      signal?.throwIfAborted();
      assertResponse(response, call);
      if (
        response.callId !== call.callId || response.name !== call.name ||
        response.expectedRevision !== call.expectedRevision || !Object.hasOwn(response, 'result') ||
        !hasOnlyKeys(response, ['version', 'conversationId', 'runId', 'name', 'expectedRevision', 'callId', 'result'])
      ) throw new Error('invalid_conversation_tool_response');
      return response.result;
    } catch (error) {
      signal?.throwIfAborted();
      const code = error instanceof Error ? error.message : '';
      const rejected = isOwnerRejection(code) || code === 'device_not_trusted' || code === 'rpc_method_not_found';
      throw new ConversationToolExecutionError(call.callId, rejected ? code : 'conversation_tool_outcome_unknown', error);
    }
  };
  return {
    discover,
    async list(scope: Scope, signal?: AbortSignal): Promise<readonly ConversationToolDescriptor[]> {
      return (await discover(scope, false, signal)).tools;
    },
    execute: (call: ConversationToolRpcCall, signal?: AbortSignal, children?: ChildGrant) => invoke(execute, call, signal, children),
    async listHooks(scope: Scope, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const request = { ...scope, version: 1 };
      parseRequest(listHooks, request);
      let response: unknown;
      try {
        response = await sendRpc(peerId, listHooks, request, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof Error && (error.message === 'rpc_method_not_found' || error.message === `rpc_method_not_found:${listHooks}`)) return [];
        throw error;
      }
      signal?.throwIfAborted();
      assertResponse(response, scope);
      if (!hasOnlyKeys(response, ['version', 'conversationId', 'runId', 'hooks'])) throw new Error('invalid_workflow_hook_catalog');
      return hookDescriptors(response.hooks);
    },
    async invokeHook(call: ConversationToolRpcCall, signal?: AbortSignal) {
      const result = await invoke(invokeHook, call, signal);
      if (record(result) && result.kind === 'pass' && hasOnlyKeys(result, ['kind'])) return undefined;
      if (record(result) && result.kind === 'value' && Object.hasOwn(result, 'value') && hasOnlyKeys(result, ['kind', 'value'])) return result.value;
      throw new Error('invalid_workflow_hook_response');
    },
  };
}
