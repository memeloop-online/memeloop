import { z } from 'zod';

import type { AgentClient } from './agentClient.js';

const id = z.string().min(1);
const names = {
  name: id.optional(),
  generateName: id.optional(),
  promptReference: id.optional(),
  idempotencyKey: id.optional(),
};
const action = z.enum(['allow', 'ask', 'deny']);

// Only the serializable inputs of AgentClient belong to the workflow. Admission,
// namespace scoping, idempotency and condition polling stay on the existing client.
const workload = z.strictObject({
  ...names,
  profileId: id.optional(),
  scriptReference: id.optional(),
  trust: z.enum(['trusted', 'restricted', 'quarantine']).optional(),
  placement: z.strictObject({
    orchestrator: id.optional(),
    nodeSelector: z.record(id, z.string()).optional(),
    requiredNode: id.optional(),
    antiAffinity: z.array(id).optional(),
    preferredNode: id.optional(),
    tolerations: z.array(id).optional(),
    dataClassification: z.enum(['public', 'internal', 'confidential', 'restricted']).optional(),
    dataResidency: z.array(id).optional(),
    requireAttestation: z.boolean().optional(),
    rollout: z.strictObject({
      batchId: id,
      excludedFaultDomains: z.array(id).optional(),
      maxConcurrentPerFaultDomain: z.int().positive().optional(),
    }).optional(),
  }).optional(),
  modelPolicy: z.strictObject({
    modelClass: id.optional(),
    allowedModelNames: z.array(id).optional(),
    budget: z.strictObject({ maxTokens: z.int().nonnegative().optional(), maxCost: z.number().nonnegative().optional() }).optional(),
  }).optional(),
  toolPolicy: z.strictObject({
    allowedToolClasses: z.array(id).optional(),
    requiredToolClasses: z.array(id).optional(),
    allowedToolIds: z.array(id).optional(),
    defaultAction: action.optional(),
    rules: z.array(z.strictObject({ pattern: id, action })).optional(),
  }).optional(),
  networkPolicy: z.strictObject({
    networkClass: id.optional(),
    egress: z.enum(['none', 'same-node', 'restricted', 'open']).optional(),
    minimumEnforcement: z.enum(['none', 'process', 'namespace', 'host', 'external']).optional(),
  }).optional(),
  storagePolicy: z.strictObject({
    storageClass: id.optional(),
    volumes: z.array(z.strictObject({ name: id, claimRef: id })).optional(),
  }).optional(),
  completionPolicy: z.enum(['complete', 'detach', 'daemon']).optional(),
  ownerReferences: z.array(z.strictObject({ apiVersion: id, kind: id, name: id, uid: id, controller: z.boolean().optional() })).optional(),
});

const run = z.strictObject({
  ...names,
  workloadName: id,
  workloadNamespace: id.optional(),
  retry: z.int().nonnegative().optional(),
  timeoutMs: z.int().positive().optional(),
});

const wait = z.strictObject({
  name: id,
  condition: z.strictObject({ type: id, status: z.enum(['True', 'False', 'Unknown']) }),
  timeout: z.int().nonnegative().optional(),
  interval: z.int().positive().optional(),
});

export function agentClientTools(client: AgentClient, isCancelled: () => boolean) {
  return [
    {
      name: 'createAgentWorkload',
      description: 'Declare a child workload with name or generateName and a profileId or scriptReference. Returns the scoped AgentWorkload.',
      schema: workload,
      execute: (arguments_: unknown, signal?: AbortSignal) => client.createWorkload({ ...workload.parse(arguments_), signal }),
    },
    {
      name: 'createAgentRun',
      description: 'Schedule a run for a workload with name or generateName. Returns the scoped AgentRun.',
      schema: run,
      execute: (arguments_: unknown, signal?: AbortSignal) => client.createRun({ ...run.parse(arguments_), signal }),
    },
    {
      name: 'waitForAgentRunCondition',
      description: 'Wait for an AgentRun condition. Timeout and polling interval are in milliseconds.',
      schema: wait,
      execute: (arguments_: unknown, signal?: AbortSignal) => {
        const { name, condition, timeout, interval } = wait.parse(arguments_);
        return client.waitForRunCondition(name, condition, { timeout, interval, signal, isCancelled });
      },
    },
  ];
}
