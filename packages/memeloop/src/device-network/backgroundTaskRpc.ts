import type { BackgroundHandoff, BackgroundTaskView } from '../agent-management/backgroundTasks.js';
import { canonicalJsonString } from '../encoding/canonicalJson.js';

export const BACKGROUND_TASK_RPC_METHOD = 'memeloop.backgroundTask';
export const BACKGROUND_TASK_RPC_LIMITS = Object.freeze({
  page: 100,
  defaultPage: 32,
  summaryBytes: 256 * 1024,
  transferBytes: 2 * 1024 * 1024,
  maxDepth: 32,
  maxNodes: 64 * 1024,
  identifierCharacters: 512,
  labelCharacters: 256,
  issueCharacters: 512,
});

export type BackgroundTaskRpcTransfer = BackgroundHandoff;
export interface BackgroundTaskRpcScope {
  conversationId: string;
  /** Routing only. Task identity is (conversationId, taskId). */
  ownerNodeId: string;
}
export interface BackgroundTaskRpcList extends BackgroundTaskRpcScope {
  cursor?: string;
  limit?: number;
}
export interface BackgroundTaskRpcGet extends BackgroundTaskRpcScope {
  taskId: string;
}
export interface BackgroundTaskRpcCancel extends BackgroundTaskRpcGet {
  expectedRevision: number;
  /** Stable across retries; requestId identifies just one wire round trip. */
  operationId: string;
}
export interface BackgroundTaskRpcPage {
  items: BackgroundTaskView[];
  nextCursor?: string;
}
export interface BackgroundTaskRpcManifest {
  /** Inert, bounded JSON. The receiving service must validate the complete manifest before staging it. */
  payload: unknown;
}

interface Inputs {
  list: BackgroundTaskRpcList;
  get: BackgroundTaskRpcGet;
  cancel: BackgroundTaskRpcCancel;
  /** Request the source to coordinate the handoff; the viewer never relays the manifest or release. */
  move: BackgroundTaskRpcTransfer;
  /** Source-only, read-only readiness probe. Acknowledgment never reserves or activates the destination. */
  preflight: BackgroundTaskRpcTransfer;
  accept: BackgroundTaskRpcTransfer & BackgroundTaskRpcManifest;
  commit: BackgroundTaskRpcTransfer;
}
type Outputs = {
  list: BackgroundTaskRpcPage;
  get: { task: BackgroundTaskView | null };
  cancel: { task: BackgroundTaskView };
} & Record<'move' | 'preflight' | 'accept' | 'commit', void>;
export type BackgroundTaskRpcAction = keyof Inputs;
export interface BackgroundTaskRpcContext {
  readonly localNodeId: string;
  /** Authenticated transport identity, never a field supplied in the request. */
  readonly remotePeerId: string;
  readonly action: BackgroundTaskRpcAction;
  readonly signal?: AbortSignal;
}

/**
 * The host owns durable operation deduplication, transfer phase transitions and recovery.
 * Only supply display-safe labels/issues and credential-free manifests.
 * Only the source can push a manifest or attest its own durable retirement via commit.
 */
export type BackgroundTaskRpcHost =
  & {
    [A in BackgroundTaskRpcAction]?: (input: Inputs[A], context: BackgroundTaskRpcContext) => Promise<Outputs[A]>;
  }
  & {
    /** Approve the exact selected pair or persisted transfer, not just a paired device. Required for every handoff action. */
    authorizeTransfer?(input: BackgroundTaskRpcTransfer, context: BackgroundTaskRpcContext): boolean | Promise<boolean>;
  };
export type BackgroundTaskRpcClient = {
  [A in BackgroundTaskRpcAction]: (input: Inputs[A], options?: { signal?: AbortSignal }) => Promise<Outputs[A]>;
};

type Header<A extends BackgroundTaskRpcAction> = { action: A; requestId: string };
export type BackgroundTaskRpcRequest = {
  [A in BackgroundTaskRpcAction]: Header<A> & Inputs[A];
}[BackgroundTaskRpcAction];
export type BackgroundTaskRpcResponse =
  | (Header<'list'> & BackgroundTaskRpcScope & Outputs['list'])
  | (Header<'get'> & BackgroundTaskRpcGet & Outputs['get'])
  | (Header<'cancel'> & BackgroundTaskRpcCancel & Outputs['cancel'])
  | (Header<'move' | 'preflight' | 'accept' | 'commit'> & BackgroundTaskRpcTransfer & { acknowledged: true });

const limits = BACKGROUND_TASK_RPC_LIMITS;
const header = ['action', 'requestId', 'conversationId'];
const scope = [...header, 'ownerNodeId'];
const get = [...scope, 'taskId'];
const cancel = [...get, 'expectedRevision', 'operationId'];
const transfer = [...header, 'transferId', 'fromNodeId', 'toNodeId'];
const viewFields = [
  'conversationId',
  'taskId',
  'ownerNodeId',
  'revision',
  'updatedAt',
  'kind',
  'state',
  'label',
  'childConversationId',
  'ok',
  'exitCode',
  'delivery',
  'issue',
] as const satisfies readonly (keyof BackgroundTaskView)[];

/** Never serialize a ledger row (get may also return results, resource IDs and restart options). */
export function projectBackgroundTaskRpcView(task: BackgroundTaskView): BackgroundTaskView {
  const view: Record<string, unknown> = {};
  for (const key of viewFields) {
    const descriptor = Object.getOwnPropertyDescriptor(task, key);
    if (!descriptor) continue;
    if (!('value' in descriptor)) invalid();
    if (descriptor.value !== undefined) view[key] = descriptor.value;
  }
  // Both may be derived verbatim from a private resume or child prompt.
  if (view.kind === 'join' || view.kind === 'agent') view.label = view.kind;
  checkView(view);
  return view;
}

function invalid(): never {
  // Neither remote data nor host exceptions belong in a wire error.
  throw new Error('invalid_background_task_rpc');
}

/**
 * Local stores can leave optional properties explicitly undefined. Omit only
 * those properties, without invoking toJSON, getters or other host code.
 * The normal wire validator still checks byte limits and all JSON values.
 */
function backgroundTaskRpcWireData(value: unknown): unknown {
  let remaining = limits.maxNodes;
  function copy(item: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > limits.maxDepth) invalid();
    if (item === null || typeof item !== 'object') return item;
    const array = Array.isArray(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) invalid();
    const keys = Reflect.ownKeys(item);
    if (keys.length > remaining + 1) invalid();
    const result: unknown[] | Record<string, unknown> = array ? [] : Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      if (typeof key !== 'string') invalid();
      if (array && key === 'length') continue;
      const field = Object.getOwnPropertyDescriptor(item, key);
      if (!field?.enumerable || !('value' in field)) invalid();
      if (Array.isArray(result)) {
        if (key !== String(result.length)) invalid();
        result.push(copy(field.value, depth + 1));
      } else if (field.value !== undefined) {
        result[key] = copy(field.value, depth + 1);
      }
    }
    if (Array.isArray(item) && result.length !== item.length) invalid();
    return result;
  }
  return copy(value, 0);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function only(value: Record<string, unknown>, keys: readonly string[]) {
  if (Object.keys(value).some(key => !keys.includes(key))) invalid();
}

function identifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > limits.identifierCharacters || value.trim() !== value) invalid();
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) invalid();
  }
}

function unsigned(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalid();
}

function checkView(value: unknown): asserts value is BackgroundTaskView {
  const task = record(value);
  only(task, viewFields);
  identifier(task.conversationId);
  identifier(task.ownerNodeId);
  identifier(task.taskId);
  unsigned(task.revision);
  unsigned(task.updatedAt);
  if (task.kind !== 'terminal' && task.kind !== 'agent' && task.kind !== 'join') invalid();
  if (!['registered', 'active', 'stopping', 'needsRepair', 'finished', 'cancelled'].includes(task.state as string)) invalid();
  if (typeof task.label !== 'string' || task.label.length > limits.labelCharacters || task.label.includes('\0')) invalid();
  if (task.childConversationId !== undefined) identifier(task.childConversationId);
  if (task.ok !== undefined && typeof task.ok !== 'boolean') invalid();
  if (task.exitCode !== undefined && task.exitCode !== null && !Number.isSafeInteger(task.exitCode)) invalid();
  if (task.delivery !== undefined && task.delivery !== 'pending' && task.delivery !== 'accepted') invalid();
  if (task.issue !== undefined && (typeof task.issue !== 'string' || task.issue.length > limits.issueCharacters || task.issue.includes('\0'))) invalid();
}

function checkEnvelope(value: unknown, response: boolean) {
  const data = record(value);
  const action: unknown = Object.getOwnPropertyDescriptor(data, 'action')?.value;
  const manifest = !response && action === 'accept';
  try {
    canonicalJsonString(data, {
      maxBytes: manifest ? limits.transferBytes : limits.summaryBytes,
      maxStringCodeUnits: 256 * 1024,
      maxStringBytes: 256 * 1024,
      maxDepth: limits.maxDepth,
      maxNodes: limits.maxNodes,
    });
  } catch {
    invalid();
  }
  identifier(data.requestId);
  identifier(data.conversationId);
  switch (data.action) {
    case 'list':
      only(data, response ? [...scope, 'items', 'nextCursor'] : [...scope, 'cursor', 'limit']);
      identifier(data.ownerNodeId);
      if (response) {
        if (!Array.isArray(data.items) || data.items.length > limits.page) invalid();
        const seen = new Set<string>();
        for (const item of data.items) {
          checkView(item);
          if (item.conversationId !== data.conversationId || item.ownerNodeId !== data.ownerNodeId || seen.has(item.taskId)) invalid();
          seen.add(item.taskId);
        }
        if (data.nextCursor !== undefined) {
          identifier(data.nextCursor);
          if (!data.items.length) invalid();
        }
      } else {
        if (data.cursor !== undefined) identifier(data.cursor);
        if (data.limit !== undefined) {
          unsigned(data.limit);
          if (!data.limit || data.limit > limits.page) invalid();
        }
      }
      break;
    case 'get':
    case 'cancel': {
      const keys = data.action === 'get' ? get : cancel;
      only(data, response ? [...keys, 'task'] : keys);
      identifier(data.ownerNodeId);
      identifier(data.taskId);
      if (data.action === 'cancel') {
        identifier(data.operationId);
        unsigned(data.expectedRevision);
      }
      if (response && !(data.action === 'get' && data.task === null)) {
        checkView(data.task);
        if (data.task.conversationId !== data.conversationId || data.task.ownerNodeId !== data.ownerNodeId || data.task.taskId !== data.taskId) invalid();
      }
      break;
    }
    case 'move':
    case 'preflight':
    case 'accept':
    case 'commit':
      only(data, manifest ? [...transfer, 'payload'] : response ? [...transfer, 'acknowledged'] : transfer);
      if (response && data.acknowledged !== true) invalid();
      identifier(data.fromNodeId);
      identifier(data.toNodeId);
      identifier(data.transferId);
      if (data.fromNodeId === data.toNodeId || (manifest && data.payload == null)) invalid();
      break;
    default:
      invalid();
  }
}

export function assertBackgroundTaskRpcRequest(value: unknown): asserts value is BackgroundTaskRpcRequest {
  checkEnvelope(value, false);
}

export function parseBackgroundTaskRpcResponse(value: unknown): BackgroundTaskRpcResponse {
  checkEnvelope(value, true);
  return value as BackgroundTaskRpcResponse;
}

/** The peer to dial is never selected from the opaque payload. */
export function backgroundTaskRpcTarget(input: BackgroundTaskRpcRequest): string {
  if ('ownerNodeId' in input) return input.ownerNodeId;
  return input.action === 'move' ? input.fromNodeId : input.toNodeId;
}

export function assertBackgroundTaskRpcCorrelation(input: BackgroundTaskRpcRequest, output: BackgroundTaskRpcResponse) {
  if (input.action !== output.action || input.requestId !== output.requestId || input.conversationId !== output.conversationId) invalid();
  if ('transferId' in input) {
    if (
      !('transferId' in output) || output.transferId !== input.transferId ||
      output.fromNodeId !== input.fromNodeId || output.toNodeId !== input.toNodeId
    ) invalid();
    return;
  }
  if (!('ownerNodeId' in output) || input.ownerNodeId !== output.ownerNodeId) invalid();
  if (input.action === 'list') {
    if (
      output.action !== 'list' || output.items.length > (input.limit ?? limits.defaultPage) ||
      (input.cursor !== undefined && input.cursor === output.nextCursor)
    ) invalid();
    return;
  }
  if (output.action === 'list' || input.taskId !== output.taskId) invalid();
  if (
    input.action === 'cancel' && (
      output.action !== 'cancel' || input.operationId !== output.operationId ||
      input.expectedRevision !== output.expectedRevision || output.task.revision < input.expectedRevision
    )
  ) invalid();
}

/** Bind to the shared, validating Agent RPC runner. Don't expose the wire header as a service result. */
export function bindBackgroundTaskRpcClient(
  request: (method: typeof BACKGROUND_TASK_RPC_METHOD, input: BackgroundTaskRpcRequest, options?: { signal?: AbortSignal }) => Promise<BackgroundTaskRpcResponse>,
  createRequestId: () => string,
): BackgroundTaskRpcClient {
  function bind<A extends BackgroundTaskRpcAction>(action: A) {
    return async (input: Inputs[A], options?: { signal?: AbortSignal }): Promise<Outputs[A]> => {
      if (Object.hasOwn(input, 'action') || Object.hasOwn(input, 'requestId')) invalid();
      const envelope: unknown = { action, requestId: createRequestId(), ...record(backgroundTaskRpcWireData(input)) };
      const response = await request(BACKGROUND_TASK_RPC_METHOD, envelope as BackgroundTaskRpcRequest, options);
      switch (response.action) {
        case 'list':
          return { items: response.items, ...(response.nextCursor === undefined ? {} : { nextCursor: response.nextCursor }) } as Outputs[A];
        case 'get':
        case 'cancel':
          return { task: response.task } as Outputs[A];
        default:
          return undefined as Outputs[A];
      }
    };
  }
  return {
    list: bind('list'),
    get: bind('get'),
    cancel: bind('cancel'),
    move: bind('move'),
    preflight: bind('preflight'),
    accept: bind('accept'),
    commit: bind('commit'),
  };
}
