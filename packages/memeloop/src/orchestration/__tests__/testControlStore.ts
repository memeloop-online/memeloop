import type { OrchestrationResource, OrchestrationResourceList, OrchestrationResourceManifest, OrchestrationResourceQuery, OrchestrationResourceReference } from '../client.js';
import {
  type ControlLeaseGrant,
  type ControlLeaseIdentity,
  type ControlLeaseRequest,
  type ControlStore,
  type ControlStoreActor,
  controlStoreApplyMatches,
  type ControlStoreApplyOptions,
  type ControlStoreAuthorizer,
  type ControlStoreCreateOptions,
  type ControlStoreStatusUpdateOptions,
} from '../controlStore.js';
import { assertControlStoreApplyPreconditions } from '../controlStoreApply.js';
import { OrchestrationError } from '../errors.js';

function key(reference: OrchestrationResourceReference) {
  return JSON.stringify([reference.apiVersion, reference.kind, reference.namespace, reference.name]);
}

function conflict(message: string): never {
  throw new OrchestrationError({ code: 'CONFLICT', message, retryable: true });
}

function unsupported(): never {
  throw new Error('Unexpected ControlStore operation in adapter test');
}

/** Single-process fixture for adapter tests. Only implement operations exercised by the tests. */
export class TestControlStore implements ControlStore {
  private readonly records = new Map<string, OrchestrationResource>();
  private readonly writes = new Map<string, OrchestrationResource>();
  private readonly leases = new Map<string, ControlLeaseGrant>();
  private revision = 0;

  constructor(private readonly authorize?: ControlStoreAuthorizer['authorize']) {}

  async get<TSpec, TStatus>(reference: OrchestrationResourceReference) {
    return structuredClone(this.records.get(key(reference)) ?? null) as OrchestrationResource<TSpec, TStatus> | null;
  }

  async list<TSpec, TStatus>(query: OrchestrationResourceQuery): Promise<OrchestrationResourceList<TSpec, TStatus>> {
    const items = [...this.records.values()].filter(resource =>
      resource.kind === query.kind &&
      (query.apiVersion === undefined || resource.apiVersion === query.apiVersion) &&
      (query.namespace === undefined || resource.metadata.namespace === query.namespace) &&
      Object.entries(query.labels ?? {}).every(([label, value]) => resource.metadata.labels?.[label] === value)
    );
    return { items: structuredClone(items) as OrchestrationResource<TSpec, TStatus>[], resourceVersion: String(this.revision) };
  }

  async create<TSpec, TStatus>(actor: ControlStoreActor, manifest: OrchestrationResourceManifest<TSpec>, options: ControlStoreCreateOptions = {}) {
    return this.write<TSpec, TStatus>('create', actor, manifest, options);
  }

  async apply<TSpec, TStatus>(actor: ControlStoreActor, manifest: OrchestrationResourceManifest<TSpec>, options: ControlStoreApplyOptions = {}) {
    return this.write<TSpec, TStatus>('apply', actor, manifest, options);
  }

  private write<TSpec, TStatus>(
    verb: 'create' | 'apply',
    actor: ControlStoreActor,
    manifest: OrchestrationResourceManifest<TSpec>,
    options: ControlStoreApplyOptions,
  ) {
    const { apiVersion, kind, metadata: { name, namespace } } = manifest;
    if (!name) throw new Error('Test resources need a name');
    const reference = { apiVersion, kind, namespace, name };
    const id = key(reference);
    const current = this.records.get(id);
    const proposedResource = manifest as OrchestrationResourceManifest;
    this.authorize?.({ actor, verb, reference, current, proposedResource });
    const token = options.idempotencyKey && JSON.stringify([actor.id, verb, id, options.idempotencyKey]);
    const previous = token && this.writes.get(token);
    if (previous) {
      if (!controlStoreApplyMatches(previous, proposedResource)) conflict('Idempotency key reused with different data');
      return structuredClone(previous) as OrchestrationResource<TSpec, TStatus>;
    }
    if (current && verb === 'create') conflict('Duplicate resource');
    assertControlStoreApplyPreconditions(current ?? null, options, options.resourceVersion);
    if (current && controlStoreApplyMatches(current, proposedResource)) return structuredClone(current) as OrchestrationResource<TSpec, TStatus>;
    const version = String(++this.revision);
    const resource = structuredClone({
      ...current,
      ...proposedResource,
      metadata: {
        ...manifest.metadata,
        name,
        uid: current?.metadata.uid ?? `test-${version}`,
        generation: (current?.metadata.generation ?? 0) + 1,
        resourceVersion: version,
        creationTimestamp: current?.metadata.creationTimestamp ?? new Date().toISOString(),
      },
    });
    this.records.set(id, resource);
    if (token) this.writes.set(token, resource);
    return structuredClone(resource) as OrchestrationResource<TSpec, TStatus>;
  }

  async updateStatus<TSpec, TStatus>(
    actor: ControlStoreActor,
    reference: OrchestrationResourceReference,
    status: TStatus,
    options: ControlStoreStatusUpdateOptions,
  ) {
    const current = this.records.get(key(reference));
    if (!current || current.metadata.resourceVersion !== options.resourceVersion) conflict('Stale status update');
    const proposedStatus = status as OrchestrationResource['status'];
    this.authorize?.({ actor, verb: 'update-status', reference, current, proposedStatus });
    const updated = { ...current, status: structuredClone(proposedStatus), metadata: { ...current.metadata, resourceVersion: String(++this.revision) } };
    this.records.set(key(reference), updated);
    return structuredClone(updated) as OrchestrationResource<TSpec, TStatus>;
  }

  async delete(actor: ControlStoreActor, reference: OrchestrationResourceReference) {
    const id = key(reference);
    this.authorize?.({ actor, verb: 'delete', reference, current: this.records.get(id) });
    const accepted = this.records.delete(id);
    if (accepted) this.revision++;
    return { accepted, reference };
  }

  async acquireLease(_actor: ControlStoreActor, { name, holder, ttlMs }: ControlLeaseRequest) {
    if (this.leases.has(name)) conflict('Lease held');
    const acquiredAt = new Date().toISOString();
    const version = String(++this.revision);
    const grant = {
      name,
      holder,
      leaseId: version,
      epoch: version,
      resourceVersion: version,
      acquiredAt,
      renewedAt: acquiredAt,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    };
    this.leases.set(name, grant);
    return grant;
  }

  async releaseLease(_actor: ControlStoreActor, identity: ControlLeaseIdentity) {
    if (this.leases.get(identity.name)?.leaseId !== identity.leaseId) conflict('Stale lease');
    this.leases.delete(identity.name);
  }

  watch = unsupported;
  renewLease = unsupported;
  compact = unsupported;
  snapshot = unsupported;
  getHealth = unsupported;
  close = unsupported;
}
