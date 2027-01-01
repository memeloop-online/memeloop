import { describe, expect, it } from 'vitest';

import { createControlStorePolicyApprovalAdapter } from '../drivers/controlStorePolicyApprovalAdapter.js';
import { DRIVER_REQUEST_API_VERSION, type DriverRequestEnvelope } from '../drivers/driverRequest.js';
import { POLICY_DECISION_API_VERSION, POLICY_DECISION_KIND, type PolicyDecisionResource } from '../resources.js';
import { createPolicyDecisionAuthorizer } from '../security/policyDecisionAuthorizer.js';
import { TestControlStore } from './testControlStore.js';

const now = () => new Date('2026-07-27T05:00:00.000Z');
const policyDigest = `sha256:${'a'.repeat(64)}`;
const subjectDigest = `sha256:${'b'.repeat(64)}`;

function request<T>(
  method: string,
  payload: T,
  idempotencyKey: string,
  actorKind: 'controller' | 'admin' | 'verifier' = 'controller',
  fencingEpoch = 1,
  resourceUid = 'workload-uid',
): DriverRequestEnvelope<T> {
  return {
    apiVersion: DRIVER_REQUEST_API_VERSION,
    method,
    resource: {
      apiVersion: 'workload.memeloop.io/v1alpha1',
      kind: 'AgentWorkload',
      name: resourceUid,
      uid: resourceUid,
      generation: 1,
    },
    fencingEpoch,
    requestId: `${method}:${idempotencyKey}`,
    idempotencyKey,
    deadline: '2026-07-27T05:01:00.000Z',
    actor: { id: `${actorKind}/policy-test`, kind: actorKind },
    session: { id: 'policy-session' },
    capabilityHandleRef: 'capability:policy',
    trace: { traceId: 'trace-policy', spanId: idempotencyKey },
    payloadSchemaDigest: `sha256:${'c'.repeat(64)}`,
    payload,
  };
}

function createDriver(store: TestControlStore, currentNow: () => Date = now) {
  return createControlStorePolicyApprovalAdapter({
    store,
    name: 'control-store-policy',
    now: currentNow,
    persistence: 'host',
    authorizeRequest: (value) =>
      value.capabilityHandleRef === 'capability:policy' &&
      value.session?.id === 'policy-session',
    threatAssumptions: [
      'the ControlStore, controller request factory, policy evaluator, and approval UI are trusted',
    ],
  });
}

describe('ControlStore production Policy/Approval adapter', () => {
  it('persists a resource approval and explains it after recreation', async () => {
    const store = new TestControlStore(createPolicyDecisionAuthorizer());
    const first = createDriver(store);
    const pending = await first.requestApproval(request(
      'policy.request-approval',
      {
        policyDigest,
        subjectKind: 'resource' as const,
        subjectDigest,
        reason: 'workload creation requires user approval',
        ttlMs: 60_000,
      },
      'approval',
    ));
    expect(pending).toMatchObject({
      kind: 'approval',
      outcome: 'pending',
      actorId: 'controller/policy-test',
    });
    const pendingResource = await store.get({
      apiVersion: POLICY_DECISION_API_VERSION,
      kind: POLICY_DECISION_KIND,
      name: pending.decisionHandle.slice('policy-decision:'.length),
    });
    await expect(store.updateStatus(
      { id: 'controller/forged-approval', kind: 'controller' },
      {
        apiVersion: POLICY_DECISION_API_VERSION,
        kind: POLICY_DECISION_KIND,
        name: pendingResource!.metadata.name,
      },
      {
        outcome: 'allow',
        decidedBy: 'controller/forged-approval',
        decidedAt: now().toISOString(),
        reasons: ['forged'],
        resolutionInputDigest: `sha256:${'f'.repeat(64)}`,
      },
      { resourceVersion: pendingResource!.metadata.resourceVersion },
    )).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const approved = await first.resolveApproval(request(
      'policy.resolve-approval',
      {
        approvalDecisionHandle: pending.decisionHandle,
        outcome: 'allow' as const,
        reason: 'approved in authenticated host UI',
      },
      'resolve',
      'admin',
    ));
    expect(approved).toMatchObject({
      outcome: 'allow',
      actorId: 'admin/policy-test',
      approval: { subjectDigest },
    });

    const recreated = createDriver(store);
    await expect(recreated.explainDecision(request(
      'policy.explain-decision',
      { decisionHandle: approved.decisionHandle },
      'explain',
    ))).resolves.toMatchObject({
      decision: { decisionHandle: approved.decisionHandle, outcome: 'allow', approval: { subjectDigest } },
      summary: expect.stringContaining('approval allow'),
    });
    const persisted = await store.list({
      apiVersion: POLICY_DECISION_API_VERSION,
      kind: POLICY_DECISION_KIND,
    });
    expect(persisted.items).toHaveLength(1);
  });

  it('rejects capability, idempotency, approval scope, and stale fencing drift', async () => {
    const store = new TestControlStore(createPolicyDecisionAuthorizer());
    const driver = createDriver(store);
    const approvalRequest = request(
      'policy.request-approval',
      {
        policyDigest,
        subjectKind: 'resource' as const,
        subjectDigest,
        reason: 'approval',
        ttlMs: 60_000,
      },
      'stable',
      'controller',
      2,
    );
    const pending = await driver.requestApproval(approvalRequest);
    await expect(driver.requestApproval({
      ...approvalRequest,
      payload: {
        ...approvalRequest.payload,
        subjectDigest: `sha256:${'d'.repeat(64)}`,
      },
    })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(driver.resolveApproval({
      ...request(
        'policy.resolve-approval',
        {
          approvalDecisionHandle: pending.decisionHandle,
          outcome: 'allow' as const,
          reason: 'forged',
        },
        'wrong-capability',
        'admin',
        2,
      ),
      capabilityHandleRef: 'capability:wrong',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(driver.explainDecision(request(
      'policy.explain-decision',
      { decisionHandle: pending.decisionHandle },
      'stale',
      'controller',
      1,
    ))).rejects.toMatchObject({ code: 'STALE_EPOCH' });
    await expect(driver.explainDecision(request(
      'policy.explain-decision',
      { decisionHandle: pending.decisionHandle },
      'foreign',
      'controller',
      2,
      'foreign-uid',
    ))).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('checks fencing across 101 decisions and fails closed on a damaged final page', async () => {
    class PagedPolicyStore extends TestControlStore {
      damage = false;

      override async list<TSpec, TStatus>(
        query: Parameters<TestControlStore['list']>[0],
        options: import('../client.js').OrchestrationListOptions = {},
      ) {
        const result = await super.list<TSpec, TStatus>(query);
        const offset = Number(options.continueToken ?? 0);
        if (offset) {
          expect(options.resourceVersionMatch).toBe('exact');
          expect(options.resourceVersion).toBe(result.resourceVersion);
        }
        const end = offset + 50;
        const items = result.items.sort((a, b) => (a as PolicyDecisionResource).spec.fencingEpoch - (b as PolicyDecisionResource).spec.fencingEpoch).slice(offset, end);
        if (this.damage && offset === 100) {
          Reflect.deleteProperty((items[0] as PolicyDecisionResource).spec, 'fencingEpoch');
        }
        return { ...result, items, ...(end < result.items.length ? { continueToken: String(end) } : {}) };
      }
    }
    const store = new PagedPolicyStore(createPolicyDecisionAuthorizer());
    const driver = createDriver(store);
    const approve = (uid: string, epoch: number) =>
      driver.requestApproval(request(
        'policy.request-approval',
        { policyDigest, subjectKind: 'resource' as const, subjectDigest, reason: 'approval', ttlMs: 60_000 },
        uid,
        'controller',
        epoch,
        uid,
      ));
    for (let i = 0; i < 100; i++) await approve('other-' + String(i), 1);
    const pending = await approve('target', 2);
    const stale = () =>
      driver.explainDecision(request(
        'policy.explain-decision',
        { decisionHandle: pending.decisionHandle },
        'stale',
        'controller',
        1,
        'target',
      ));
    await expect(stale()).rejects.toMatchObject({ code: 'STALE_EPOCH' });
    store.damage = true;
    await expect(stale()).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('treats an unresolved durable approval as denied after expiry', async () => {
    const store = new TestControlStore(createPolicyDecisionAuthorizer());
    let current = new Date('2026-07-27T05:00:00.000Z');
    const first = createDriver(store, () => current);
    const pending = await first.requestApproval(request(
      'policy.request-approval',
      {
        policyDigest,
        subjectKind: 'resource' as const,
        subjectDigest,
        reason: 'approval',
        ttlMs: 1000,
      },
      'expiring',
    ));
    expect(pending.outcome).toBe('pending');

    current = new Date('2026-07-27T05:00:02.000Z');
    const recreated = createDriver(store, () => current);
    await expect(recreated.explainDecision(request(
      'policy.explain-decision',
      { decisionHandle: pending.decisionHandle },
      'expired-explanation',
    ))).resolves.toMatchObject({
      decision: {
        outcome: 'deny',
        reasons: ['approval expired without an administrator resolution'],
      },
    });
  });
});
