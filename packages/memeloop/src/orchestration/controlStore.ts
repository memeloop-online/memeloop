import type {
  OrchestrationCallOptions,
  OrchestrationDeleteOptions,
  OrchestrationDeleteResult,
  OrchestrationGetOptions,
  OrchestrationListOptions,
  OrchestrationPreconditions,
  OrchestrationResource,
  OrchestrationResourceList,
  OrchestrationResourceManifest,
  OrchestrationResourceQuery,
  OrchestrationResourceReference,
  OrchestrationResourceStatus,
  OrchestrationWatchEvent,
  OrchestrationWatchOptions,
} from './client.js';
import { OrchestrationError } from './errors.js';

export type ControlStoreVerb =
  | 'create'
  | 'apply'
  | 'update-status'
  | 'delete'
  | 'acquire-lease'
  | 'renew-lease'
  | 'release-lease';

export interface ControlStoreActor {
  id: string;
  kind: 'controller' | 'verifier' | 'admin';
  properties?: string[];
}

export interface ControlStoreAuthorizationRequest {
  actor: ControlStoreActor;
  verb: ControlStoreVerb;
  reference: OrchestrationResourceReference;
  current?: OrchestrationResource;
  proposedResource?: OrchestrationResourceManifest;
  proposedStatus?: OrchestrationResourceStatus;
}

export interface ControlStoreAuthorizer {
  /** Must return synchronously so authorization and the protected write share one transaction. */
  authorize(request: ControlStoreAuthorizationRequest): void;
}

export interface ControlStoreCreateOptions {
  idempotencyKey?: string;
  /**
   * Host-only fencing predicate. The create commits only while this exact
   * lease identity remains current and unexpired.
   */
  leasePrecondition?: ControlLeaseIdentity;
  dryRun?: boolean;
}

export interface ControlStoreApplyOptions extends OrchestrationCallOptions {
  /** Required when changing an existing spec; omitted only for create/same-spec retry. */
  resourceVersion?: string;
  idempotencyKey?: string;
  /** Declarative field ownership identity for server-side apply semantics. */
  fieldManager?: string;
  /** Force ownership changes when applying fields managed by another actor. */
  force?: boolean;
  /** Exact identity/version predicates checked atomically by the backend. */
  preconditions?: OrchestrationPreconditions;
  /**
   * Host-only fencing predicate. The apply commits only while this exact
   * lease identity remains current and unexpired.
   */
  leasePrecondition?: ControlLeaseIdentity;
  dryRun?: boolean;
}

export interface ControlStoreStatusUpdateOptions {
  /** Exact compare-and-swap precondition. */
  resourceVersion: string;
  idempotencyKey?: string;
  dryRun?: boolean;
}

export interface ControlLeaseRequest {
  name: string;
  holder: string;
  ttlMs: number;
}

export interface ControlLeaseIdentity {
  name: string;
  holder: string;
  leaseId: string;
  epoch: string;
}

export interface ControlLeaseGrant extends ControlLeaseIdentity {
  acquiredAt: string;
  renewedAt: string;
  expiresAt: string;
  resourceVersion: string;
}

export interface ControlStoreCompactionResult {
  compactedThrough: string;
  resourceVersion: string;
}

export interface ControlStoreSnapshotResult {
  resourceVersion: string;
  createdAt: string;
}

export interface ControlStoreHealth {
  healthy: boolean;
  resourceVersion: string;
  detail?: string;
}

/**
 * Trusted controller-facing state store. Agent-facing clients never receive
 * status, lease, compaction, snapshot, or actor-selection capabilities.
 */
export interface ControlStore {
  get<TSpec = Record<string, unknown>, TStatus = OrchestrationResourceStatus>(
    reference: OrchestrationResourceReference,
    options?: OrchestrationGetOptions,
  ): Promise<OrchestrationResource<TSpec, TStatus> | null>;

  list<TSpec = Record<string, unknown>, TStatus = OrchestrationResourceStatus>(
    query: OrchestrationResourceQuery,
    options?: OrchestrationListOptions,
  ): Promise<OrchestrationResourceList<TSpec, TStatus>>;

  watch<TSpec = Record<string, unknown>, TStatus = OrchestrationResourceStatus>(
    query: OrchestrationResourceQuery,
    options?: OrchestrationWatchOptions,
  ): AsyncIterable<OrchestrationWatchEvent<TSpec, TStatus>>;

  create<TSpec = Record<string, unknown>, TStatus = OrchestrationResourceStatus>(
    actor: ControlStoreActor,
    resource: OrchestrationResourceManifest<TSpec>,
    options?: ControlStoreCreateOptions,
  ): Promise<OrchestrationResource<TSpec, TStatus>>;

  apply<TSpec = Record<string, unknown>, TStatus = OrchestrationResourceStatus>(
    actor: ControlStoreActor,
    resource: OrchestrationResourceManifest<TSpec>,
    options?: ControlStoreApplyOptions,
  ): Promise<OrchestrationResource<TSpec, TStatus>>;

  updateStatus<TSpec = Record<string, unknown>, TStatus = OrchestrationResourceStatus>(
    actor: ControlStoreActor,
    reference: OrchestrationResourceReference,
    status: TStatus,
    options: ControlStoreStatusUpdateOptions,
  ): Promise<OrchestrationResource<TSpec, TStatus>>;

  delete(
    actor: ControlStoreActor,
    reference: OrchestrationResourceReference,
    options?: OrchestrationDeleteOptions,
  ): Promise<OrchestrationDeleteResult>;

  acquireLease(actor: ControlStoreActor, request: ControlLeaseRequest): Promise<ControlLeaseGrant>;
  renewLease(actor: ControlStoreActor, identity: ControlLeaseIdentity, ttlMs: number): Promise<ControlLeaseGrant>;
  releaseLease(actor: ControlStoreActor, identity: ControlLeaseIdentity): Promise<void>;

  compact(throughResourceVersion: string): Promise<ControlStoreCompactionResult>;
  snapshot(targetPath: string): Promise<ControlStoreSnapshotResult>;
  getHealth(): Promise<ControlStoreHealth>;
  close(): Promise<void>;
}

/** Key-order-independent structural form used by every ControlStore backend. */
export function canonicalControlStoreValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) {
    return `[${value.map(canonicalControlStoreValue).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, item]) => `${JSON.stringify(key)}:${canonicalControlStoreValue(item)}`)
        .join(',')
    }}`;
  }
  return JSON.stringify(value) ?? typeof value;
}

const DECLARATIVE_METADATA_FIELDS = [
  'labels',
  'annotations',
  'ownerReferences',
  'finalizers',
] as const;

/** Whether an apply manifest is already represented by the stored resource. */
export function controlStoreApplyMatches(
  current: OrchestrationResource,
  proposed: OrchestrationResourceManifest,
): boolean {
  if (
    canonicalControlStoreValue(current.spec) !==
      canonicalControlStoreValue(proposed.spec)
  ) {
    return false;
  }
  return DECLARATIVE_METADATA_FIELDS.every((field) => {
    const desired = proposed.metadata[field];
    return desired === undefined ||
      canonicalControlStoreValue(current.metadata[field]) ===
        canonicalControlStoreValue(desired);
  });
}

/** Internal complete lookups must never combine revisions or accept a partial result. */
export async function listControlStoreSnapshot<TSpec = Record<string, unknown>, TStatus = OrchestrationResourceStatus>(
  store: Pick<ControlStore, 'list'>,
  query: OrchestrationResourceQuery,
): Promise<Array<OrchestrationResource<TSpec, TStatus>>> {
  const items: Array<OrchestrationResource<TSpec, TStatus>> = [];
  const seen = new Set<string>();
  let page = await store.list<TSpec, TStatus>(query);
  const resourceVersion = page?.resourceVersion;
  for (;;) {
    if (
      typeof resourceVersion !== 'string' || !resourceVersion.trim() ||
      page?.resourceVersion !== resourceVersion || !Array.isArray(page.items)
    ) {
      throw new OrchestrationError({ code: 'INVALID', message: 'invalid or inconsistent control store snapshot', retryable: false });
    }
    for (const item of page.items) items.push(item);
    const { continueToken } = page;
    if (continueToken === undefined) return items;
    if (typeof continueToken !== 'string' || !continueToken.trim() || seen.has(continueToken)) {
      throw new OrchestrationError({ code: 'INVALID', message: 'invalid or repeated control store continuation token', retryable: false });
    }
    seen.add(continueToken);
    page = await store.list<TSpec, TStatus>(query, {
      continueToken,
      resourceVersion,
      resourceVersionMatch: 'exact',
    });
  }
}
