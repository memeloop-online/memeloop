import { OrchestrationError } from '../errors.js';
import type { PersistedPolicyDecisionKind } from '../resources.js';

import type { DriverConformanceSuite } from './driverConformance.js';
import { canonicalDriverValue, type DriverRequestEnvelope } from './driverRequest.js';
import {
  allocateManagementHandle,
  createManagementDriverContext,
  managementConformanceSuite,
  managementInvalid as invalid,
  managementLease,
  requireManagementString,
} from './managementDriverFramework.js';

export type PolicyDecisionKind = PersistedPolicyDecisionKind;
const POLICY_DECISIONS: readonly PolicyDecisionKind[] = ['resource-admission', 'approval', 'transition'];
export type PolicyDecisionOutcome = 'allow' | 'deny' | 'pending';

export interface PolicyApprovalCapabilities {
  name: string;
  decisions: PolicyDecisionKind[];
  defaultOutcome: 'deny';
  supportsDurableApproval: boolean;
  supportsExplanation: boolean;
  persistence: 'process' | 'host' | 'external';
  threatAssumptions: string[];
}

export interface PolicyDecision {
  decisionHandle: string;
  resourceUid: string;
  kind: PolicyDecisionKind;
  outcome: PolicyDecisionOutcome;
  policyDigest: string;
  inputDigest: string;
  actorId: string;
  reasons: string[];
  obligations: string[];
  decidedAt: string;
  approval?: {
    subjectDigest: string;
    requestedBy: string;
    requestedAt: string;
    expiresAt: string;
    decidedBy?: string;
    resolvedAt?: string;
    resolutionInputDigest?: string;
  };
}

export interface PolicyExplanation {
  decision: PolicyDecision;
  summary: string;
}

export interface PolicyApprovalManagementDriver {
  getCapabilities(): Promise<PolicyApprovalCapabilities>;
  admitResource(
    request: DriverRequestEnvelope<{
      policyDigest: string;
      resourceApiVersion: string;
      resourceKind: string;
    }>,
  ): Promise<PolicyDecision>;
  requestApproval(
    request: DriverRequestEnvelope<{
      policyDigest: string;
      subjectKind: 'resource' | 'transition';
      subjectDigest: string;
      reason: string;
      ttlMs: number;
    }>,
  ): Promise<PolicyDecision>;
  resolveApproval(
    request: DriverRequestEnvelope<{
      approvalDecisionHandle: string;
      outcome: 'allow' | 'deny';
      reason: string;
    }>,
  ): Promise<PolicyDecision>;
  verifyTransition(
    request: DriverRequestEnvelope<{
      policyDigest: string;
      transition: string;
      from: string;
      to: string;
      evidenceDigest: string;
    }>,
  ): Promise<PolicyDecision>;
  explainDecision(
    request: DriverRequestEnvelope<{ decisionHandle: string }>,
  ): Promise<PolicyExplanation>;
}

export interface FakePolicyApprovalState {
  decisions: Map<string, PolicyDecision>;
  idempotency: Map<string, string>;
  idempotencyFingerprints: Map<string, string>;
  fences: Map<string, number>;
  nextHandle: number;
}

export function createFakePolicyApprovalState(): FakePolicyApprovalState {
  return {
    decisions: new Map(),
    idempotency: new Map(),
    idempotencyFingerprints: new Map(),
    fences: new Map(),
    nextHandle: 1,
  };
}

const SHA256 = /^sha256:[a-f0-9]{64}$/;

function requiredString(value: unknown, field: string): string {
  return requireManagementString(value, field, 'policy');
}

async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalDriverValue(value));
  const result = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${
    [...new Uint8Array(result)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
  }`;
}

/**
 * Deterministic, durable-state policy reference. Its allow rules are explicit
 * constructor-owned configuration; request payloads can never grant authority.
 */
export function createFakePolicyApprovalManagementDriver(options: {
  state?: FakePolicyApprovalState;
  now?: () => Date;
  admittedResourceTypes?: Array<{ apiVersion: string; kind: string }>;
  allowedTransitions?: string[];
} = {}): PolicyApprovalManagementDriver {
  const state = options.state ?? createFakePolicyApprovalState();
  const now = options.now ?? (() => new Date());
  const admittedResourceTypes = new Set(
    (options.admittedResourceTypes ?? [
      { apiVersion: 'workload.memeloop.io/v1alpha1', kind: 'AgentWorkload' },
    ]).map(({ apiVersion, kind }) => `${apiVersion}/${kind}`),
  );
  const allowedTransitions = new Set(
    options.allowedTransitions ?? [
      'ArtifactRecord:quarantined->verified',
      'Node:restricted->trusted',
    ],
  );

  const context = createManagementDriverContext({
    state,
    now,
    driverName: 'policy',
  });

  function validate<T>(
    request: DriverRequestEnvelope<T>,
    expectedMethod: string,
    actorKinds: Array<'controller' | 'verifier' | 'admin'>,
  ): void {
    context.validate(request, expectedMethod, { actorKinds });
  }

  function assertPolicyDigest(value: string): void {
    if (!SHA256.test(value)) invalid('policyDigest must be a canonical sha256 digest');
  }

  function owned(handle: string, resourceUid: string): PolicyDecision {
    const decision = state.decisions.get(handle);
    if (!decision) {
      throw new OrchestrationError({
        code: 'NOT_FOUND',
        message: `policy decision '${handle}' was not found`,
        retryable: false,
      });
    }
    if (decision.resourceUid !== resourceUid) {
      throw new OrchestrationError({
        code: 'FORBIDDEN',
        message: `policy decision '${handle}' belongs to another resource`,
        retryable: false,
      });
    }
    return decision;
  }

  async function decide(
    request: DriverRequestEnvelope,
    operation: string,
    kind: PolicyDecisionKind,
    outcome: PolicyDecisionOutcome,
    policyDigest: string,
    reasons: string[],
    obligations: string[] = [],
    approval?: PolicyDecision['approval'],
  ): Promise<PolicyDecision> {
    assertPolicyDigest(policyDigest);
    const previousHandle = context.replay(request, operation);
    if (previousHandle) {
      return structuredClone(owned(previousHandle, request.resource.uid));
    }
    const decision: PolicyDecision = {
      decisionHandle: allocateManagementHandle(state, 'policy-decision'),
      resourceUid: request.resource.uid,
      kind,
      outcome,
      policyDigest,
      inputDigest: await digest(request.payload),
      actorId: request.actor.id,
      reasons,
      obligations,
      decidedAt: now().toISOString(),
      approval,
    };
    state.decisions.set(decision.decisionHandle, decision);
    context.remember(request, operation, decision.decisionHandle);
    return structuredClone(decision);
  }

  return {
    async getCapabilities() {
      return {
        name: 'fake-policy-approval',
        decisions: [...POLICY_DECISIONS],
        defaultOutcome: 'deny',
        supportsDurableApproval: true,
        supportsExplanation: true,
        persistence: 'host',
        threatAssumptions: [
          'the injected state, policy configuration, and authenticated actors are trusted',
        ],
      };
    },
    async admitResource(request) {
      validate(request, 'policy.admit-resource', ['controller', 'admin']);
      const policyDigest = requiredString(request.payload, 'policyDigest');
      const resourceApiVersion = requiredString(request.payload, 'resourceApiVersion');
      const resourceKind = requiredString(request.payload, 'resourceKind');
      const allowed = admittedResourceTypes.has(`${resourceApiVersion}/${resourceKind}`);
      return decide(
        request,
        'admit-resource',
        'resource-admission',
        allowed ? 'allow' : 'deny',
        policyDigest,
        [
          allowed
            ? `trusted policy admits ${resourceApiVersion}/${resourceKind}`
            : `trusted policy does not admit ${resourceApiVersion}/${resourceKind}`,
        ],
      );
    },
    async requestApproval(request) {
      validate(request, 'policy.request-approval', ['controller', 'admin']);
      const policyDigest = requiredString(request.payload, 'policyDigest');
      const subjectDigest = requiredString(request.payload, 'subjectDigest');
      requiredString(request.payload, 'reason');
      if (!['resource', 'transition'].includes(request.payload.subjectKind)) invalid('approval subjectKind is invalid');
      if (!SHA256.test(subjectDigest)) invalid('approval subjectDigest is invalid');
      if (
        !Number.isSafeInteger(request.payload.ttlMs) ||
        request.payload.ttlMs < 1 ||
        request.payload.ttlMs > 15 * 60_000
      ) invalid('approval ttlMs must be between 1 and 900000');
      const lease = managementLease(now, request.payload.ttlMs, 15 * 60_000, 'policy approval');
      return decide(
        request,
        'request-approval',
        'approval',
        'pending',
        policyDigest,
        ['approval awaits an authenticated administrator decision'],
        ['deny if unresolved or expired'],
        {
          subjectDigest,
          requestedBy: request.actor.id,
          requestedAt: lease.issuedAt,
          expiresAt: lease.expiresAt,
        },
      );
    },
    async resolveApproval(request) {
      validate(request, 'policy.resolve-approval', ['admin']);
      const handle = requiredString(request.payload, 'approvalDecisionHandle');
      const reason = requiredString(request.payload, 'reason');
      if (!['allow', 'deny'].includes(request.payload.outcome)) {
        invalid('approval outcome must be allow or deny');
      }
      const decision = owned(handle, request.resource.uid);
      if (decision.kind !== 'approval') invalid('decision is not an approval');
      if (
        decision.approval &&
        Date.parse(decision.approval.expiresAt) <= now().getTime()
      ) {
        decision.outcome = 'deny';
        decision.reasons = ['approval expired before resolution'];
        decision.decidedAt = now().toISOString();
        decision.approval.resolvedAt = now().toISOString();
        throw new OrchestrationError({
          code: 'TIMEOUT',
          message: 'approval expired before resolution',
          retryable: false,
        });
      }
      if (decision.outcome !== 'pending') {
        if (decision.outcome !== request.payload.outcome) {
          throw new OrchestrationError({
            code: 'CONFLICT',
            message: 'resolved approval outcome is immutable',
            retryable: false,
          });
        }
        return structuredClone(decision);
      }
      decision.outcome = request.payload.outcome;
      decision.reasons = [reason];
      decision.decidedAt = now().toISOString();
      decision.actorId = request.actor.id;
      decision.approval = {
        ...(decision.approval as NonNullable<PolicyDecision['approval']>),
        decidedBy: request.actor.id,
        resolvedAt: now().toISOString(),
        resolutionInputDigest: await digest(request.payload),
      };
      return structuredClone(decision);
    },
    async verifyTransition(request) {
      validate(request, 'policy.verify-transition', ['verifier']);
      const policyDigest = requiredString(request.payload, 'policyDigest');
      const transition = requiredString(request.payload, 'transition');
      const from = requiredString(request.payload, 'from');
      const to = requiredString(request.payload, 'to');
      const evidenceDigest = requiredString(request.payload, 'evidenceDigest');
      if (!SHA256.test(evidenceDigest)) invalid('transition evidenceDigest is invalid');
      const transitionKey = `${transition}:${from}->${to}`;
      const allowed = allowedTransitions.has(transitionKey);
      return decide(
        request,
        'verify-transition',
        'transition',
        allowed ? 'allow' : 'deny',
        policyDigest,
        [
          allowed
            ? `verifier evidence permits ${transitionKey}`
            : `trusted transition policy does not permit ${transitionKey}`,
        ],
        allowed ? ['ControlStore CAS must bind the unchanged evidence digest'] : [],
      );
    },
    async explainDecision(request) {
      validate(request, 'policy.explain-decision', [
        'controller',
        'verifier',
        'admin',
      ]);
      const decision = owned(
        requiredString(request.payload, 'decisionHandle'),
        request.resource.uid,
      );
      return {
        decision: structuredClone(decision),
        summary: `${decision.kind} ${decision.outcome}: ${decision.reasons.join('; ')}`,
      };
    },
  };
}

export function createPolicyApprovalConformanceSuite(options: {
  createRequest<T>(
    method: string,
    payload: T,
    idempotencyKey: string,
    fencingEpoch?: number,
    resourceUid?: string,
    actorKind?: 'controller' | 'verifier' | 'admin',
  ): DriverRequestEnvelope<T>;
  recreate(driver: PolicyApprovalManagementDriver): PolicyApprovalManagementDriver;
}): DriverConformanceSuite {
  const policyDigest = `sha256:${'a'.repeat(64)}`;
  return managementConformanceSuite('policy-approval', [
    {
      name: 'declares default-deny durable and explainable capabilities',
      description: 'The security and persistence posture is explicit',
      run: async (value) => {
        const capabilities = await (value as PolicyApprovalManagementDriver)
          .getCapabilities();
        if (
          capabilities.decisions.length !== POLICY_DECISIONS.length ||
          !POLICY_DECISIONS.every((kind) => capabilities.decisions.includes(kind)) ||
          capabilities.defaultOutcome !== 'deny' ||
          !capabilities.supportsDurableApproval ||
          !capabilities.supportsExplanation ||
          !capabilities.threatAssumptions.length
        ) throw new Error('policy capabilities are incomplete');
      },
    },
    {
      name: 'resource admission is trusted and defaults to deny',
      description: 'Caller data cannot self-authorize unsupported work',
      run: async (value) => {
        const driver = value as PolicyApprovalManagementDriver;
        const admitted = await driver.admitResource(options.createRequest(
          'policy.admit-resource',
          {
            policyDigest,
            resourceApiVersion: 'workload.memeloop.io/v1alpha1',
            resourceKind: 'AgentWorkload',
          },
          'admit',
        ));
        const denied = await driver.admitResource(options.createRequest(
          'policy.admit-resource',
          { policyDigest, resourceApiVersion: 'evil/v1', resourceKind: 'AgentWorkload' },
          'deny',
        ));
        if (admitted.outcome !== 'allow' || denied.outcome !== 'deny') throw new Error('admission did not fail closed');
      },
    },
    {
      name: 'approval survives restart and preserves its subject',
      description: 'An authenticated administrator can resolve a pending resource approval after restart',
      run: async (value) => {
        let driver = value as PolicyApprovalManagementDriver;
        const approval = await driver.requestApproval(options.createRequest(
          'policy.request-approval',
          {
            policyDigest,
            subjectKind: 'resource' as const,
            subjectDigest: `sha256:${'b'.repeat(64)}`,
            reason: 'workload creation requested',
            ttlMs: 60_000,
          },
          'approval',
        ));
        if (approval.outcome !== 'pending') throw new Error('approval is not pending');
        driver = options.recreate(driver);
        const resolved = await driver.resolveApproval(options.createRequest(
          'policy.resolve-approval',
          {
            approvalDecisionHandle: approval.decisionHandle,
            outcome: 'allow' as const,
            reason: 'authenticated operator approved',
          },
          'resolve',
          1,
          'policy-uid-1',
          'admin',
        ));
        if (
          resolved.outcome !== 'allow' ||
          resolved.policyDigest !== policyDigest ||
          resolved.approval?.subjectDigest !== approval.approval?.subjectDigest ||
          !resolved.approval?.decidedBy ||
          !resolved.approval.resolutionInputDigest
        ) {
          throw new Error('approval resolution did not preserve the subject or administrator evidence');
        }
      },
    },
    {
      name: 'transition verification is verifier-only and explainable',
      description: 'Sensitive transitions require verifier evidence',
      run: async (value) => {
        const driver = value as PolicyApprovalManagementDriver;
        await driver.verifyTransition(options.createRequest(
          'policy.verify-transition',
          {
            policyDigest,
            transition: 'ArtifactRecord',
            from: 'quarantined',
            to: 'verified',
            evidenceDigest: `sha256:${'c'.repeat(64)}`,
          },
          'transition',
          1,
          'policy-uid-1',
          'verifier',
        ));
        const decision = await driver.admitResource(options.createRequest(
          'policy.admit-resource',
          { policyDigest, resourceApiVersion: 'unsupported/v1', resourceKind: 'Unknown' },
          'explain-source',
        ));
        const explanation = await driver.explainDecision(options.createRequest(
          'policy.explain-decision',
          { decisionHandle: decision.decisionHandle },
          'explain',
        ));
        if (!explanation.summary.includes('deny') || !decision.inputDigest.startsWith('sha256:')) {
          throw new Error('decision explanation is incomplete');
        }
        await driver.verifyTransition(options.createRequest(
          'policy.verify-transition',
          {
            policyDigest,
            transition: 'ArtifactRecord',
            from: 'quarantined',
            to: 'verified',
            evidenceDigest: `sha256:${'c'.repeat(64)}`,
          },
          'wrong-actor',
        )).then(
          () => {
            throw new Error('controller verified a protected transition');
          },
          () => undefined,
        );
      },
    },
    {
      name: 'validates durable ownership, idempotency, and fencing after restart',
      description: 'Distributed retries converge without weakening isolation',
      run: async (value) => {
        let driver = value as PolicyApprovalManagementDriver;
        const request = options.createRequest(
          'policy.admit-resource',
          {
            policyDigest,
            resourceApiVersion: 'workload.memeloop.io/v1alpha1',
            resourceKind: 'AgentWorkload',
          },
          'durable',
          3,
        );
        const first = await driver.admitResource(request);
        driver = options.recreate(driver);
        const retry = await driver.admitResource(request);
        if (first.decisionHandle !== retry.decisionHandle) throw new Error('retry diverged');
        await driver.admitResource({
          ...request,
          payload: { ...request.payload, resourceKind: 'AgentRun' },
        }).then(
          () => {
            throw new Error('idempotency drift was accepted');
          },
          () => undefined,
        );
        await driver.explainDecision(options.createRequest(
          'policy.explain-decision',
          { decisionHandle: first.decisionHandle },
          'foreign',
          3,
          'foreign-policy-uid',
        )).then(
          () => {
            throw new Error('foreign decision was disclosed');
          },
          () => undefined,
        );
        await driver.admitResource(options.createRequest(
          'policy.admit-resource',
          {
            policyDigest,
            resourceApiVersion: 'workload.memeloop.io/v1alpha1',
            resourceKind: 'AgentWorkload',
          },
          'stale',
          2,
        )).then(
          () => {
            throw new Error('stale fencing epoch was accepted');
          },
          () => undefined,
        );
      },
    },
  ]);
}
