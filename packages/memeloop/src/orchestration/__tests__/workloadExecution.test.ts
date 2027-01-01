import { describe, expect, it, vi } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import type { WorkflowContext } from '../../types.js';
import { createInProcessLoopRuntimeDriver } from '../loopRuntimeDriver.js';
import {
  AGENT_RUN_API_VERSION,
  AGENT_WORKLOAD_API_VERSION,
  AGENT_WORKLOAD_KIND,
  type AgentRunResource,
  type AgentWorkloadResource,
  MODEL_ENDPOINT_API_VERSION,
  MODEL_ENDPOINT_KIND,
  type ModelEndpointResource,
} from '../resources.js';

function fakeContext(): WorkflowContext {
  const storage = createTestStorage();
  return {
    storage,
    llmProvider: { name: 'dummy', chat: async () => undefined } as never,
    tools: { registerTool: () => {}, getTool: () => undefined, listTools: () => [] } as never,
    syncAdapters: [],
    network: { start: async () => {}, stop: async () => {} },
    localNodeId: 'test-node',
    loopScriptPolicy: {
      allowSource: true,
      scriptLoadGate: { admitScriptLoad: () => ({ allowed: true, trustClass: 'trusted' as const }) },
    },
  };
}

function workloadResource(name: string, spec: AgentWorkloadResource['spec']): AgentWorkloadResource {
  return {
    apiVersion: AGENT_WORKLOAD_API_VERSION,
    kind: AGENT_WORKLOAD_KIND,
    metadata: { name, namespace: 'default', uid: `uid-${name}`, generation: 1, resourceVersion: '1', creationTimestamp: '' },
    spec,
  };
}

function runResource(name: string): AgentRunResource {
  return {
    apiVersion: AGENT_RUN_API_VERSION,
    kind: 'AgentRun',
    metadata: { name, namespace: 'default', uid: `uid-${name}`, generation: 1, resourceVersion: '1', creationTimestamp: '' },
    spec: { workloadRef: { apiVersion: AGENT_WORKLOAD_API_VERSION, kind: AGENT_WORKLOAD_KIND, name: 'w1' } },
  };
}

const OK_SCRIPT = 'export default async function* s() { yield { type: "message", data: "ok" }; }';

describe('createInProcessLoopRuntimeDriver', () => {
  it('executes a script workload to Completed with the collected summary', async () => {
    const driver = createInProcessLoopRuntimeDriver(fakeContext());
    const handle = await driver.start({
      workload: workloadResource('w1', { scriptReference: 'sha256:abc' }),
      run: runResource('w1-run'),
      scriptSource: OK_SCRIPT,
      message: 'hello',
    });

    const outcome = await handle.wait();
    expect(outcome.phase).toBe('Completed');
    expect(outcome.summary).toContain('ok');
  });

  it('runs admitted source as a workflow and keeps the workload artifact reference out of the Persona', async () => {
    const context = fakeContext();
    const admitScriptLoad = vi.fn(() => ({ allowed: true, trustClass: 'trusted' as const }));
    context.loopScriptPolicy = { allowSource: true, scriptLoadGate: { admitScriptLoad } };
    const scriptSource = `export default async function* run({ persona, createState, input }) {
      createState();
      yield { type: 'message', data: JSON.stringify({ persona, message: input.message }) };
    }`;
    const handle = await createInProcessLoopRuntimeDriver(context).start({
      workload: workloadResource('worker', { scriptReference: 'sha256:artifact' }),
      run: runResource('run-worker'),
      scriptSource,
      message: 'task',
    });
    const outcome = await handle.wait();
    expect(outcome.phase).toBe('Completed');
    expect(JSON.parse(outcome.summary!)).toEqual({
      persona: {
        id: 'workload:worker',
        name: 'worker',
        description: 'AgentWorkload script execution',
        workflow: { kind: 'source', source: scriptSource },
      },
      message: 'task',
    });
    expect(admitScriptLoad).toHaveBeenCalledWith(expect.objectContaining({ reference: { kind: 'source', source: scriptSource } }));
  });

  it('cannot use a resolved artifact or stored Persona to bypass the host source load gate', async () => {
    const context = fakeContext();
    const admitScriptLoad = vi.fn(() => ({ allowed: false, reason: 'blocked-by-host' }));
    context.loopScriptPolicy = { allowSource: true, scriptLoadGate: { admitScriptLoad } };
    context.resolveAgentDefinition = async id => ({
      id,
      name: 'Private',
      description: '',
      workflow: { kind: 'source', source: OK_SCRIPT },
      toolPolicy: { disabledTools: ['file-read'] },
    });
    const driver = createInProcessLoopRuntimeDriver(context);
    for (const spec of [{ scriptReference: 'sha256:artifact' }, { profileId: 'worker' }]) {
      const handle = await driver.start({ workload: workloadResource('worker', spec), run: runResource('run-worker'), scriptSource: OK_SCRIPT });
      expect(await handle.wait()).toMatchObject({ phase: 'Failed', error: { message: expect.stringContaining('blocked-by-host') } });
    }
    expect(admitScriptLoad).toHaveBeenCalledTimes(2);
  });

  it('rejects a script workload without resolved source', async () => {
    const driver = createInProcessLoopRuntimeDriver(fakeContext());
    await expect(
      driver.start({ workload: workloadResource('w1', { scriptReference: 'sha256:abc' }), run: runResource('w1-run') }),
    ).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('rejects a profile workload whose profile does not exist', async () => {
    const driver = createInProcessLoopRuntimeDriver(fakeContext());
    await expect(
      driver.start({ workload: workloadResource('w1', { profileId: 'missing:profile' }), run: runResource('w1-run') }),
    ).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('fails closed without a valid model binding or remote transport', async () => {
    const driver = createInProcessLoopRuntimeDriver(fakeContext());
    const modelWorkload = workloadResource('w1', {
      scriptReference: 'sha256:abc',
      modelPolicy: { modelClass: 'chat' },
    });
    await expect(
      driver.start({
        workload: modelWorkload,
        run: runResource('w1-run'),
        scriptSource: OK_SCRIPT,
      }),
    ).rejects.toMatchObject({ code: 'INVALID' });

    modelWorkload.status = { assignedNode: 'worker-a' };
    const endpoint: ModelEndpointResource = {
      apiVersion: MODEL_ENDPOINT_API_VERSION,
      kind: MODEL_ENDPOINT_KIND,
      metadata: {
        name: 'remote-model',
        uid: 'endpoint-uid',
        generation: 1,
        resourceVersion: '1',
        creationTimestamp: '',
      },
      spec: {
        modelClassRef: {
          apiVersion: 'models.memeloop.io/v1alpha1',
          kind: 'ModelClass',
          name: 'chat',
        },
        nodeId: 'worker-b',
        endpoint: 'gateway://worker-b',
      },
    };
    const boundRun = runResource('w1-run');
    boundRun.status = {
      phase: 'Pending',
      assignedModelEndpoint: {
        apiVersion: endpoint.apiVersion,
        kind: endpoint.kind,
        name: endpoint.metadata.name,
        uid: endpoint.metadata.uid,
      },
    };
    await expect(
      driver.start({
        workload: modelWorkload,
        run: boundRun,
        modelEndpoint: endpoint,
        scriptSource: OK_SCRIPT,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('consumes a host-resolved provider for a bound remote endpoint', async () => {
    const resolvedProvider = { name: 'remote', chat: async () => undefined } as never;
    let resolved = 0;
    const driver = createInProcessLoopRuntimeDriver(fakeContext(), {
      resolveModelProvider: async () => {
        resolved += 1;
        return resolvedProvider;
      },
    });
    const modelWorkload = workloadResource('w1', {
      scriptReference: 'sha256:abc',
      modelPolicy: { modelClass: 'chat' },
    });
    modelWorkload.status = { assignedNode: 'worker-a' };
    const endpoint: ModelEndpointResource = {
      apiVersion: MODEL_ENDPOINT_API_VERSION,
      kind: MODEL_ENDPOINT_KIND,
      metadata: {
        name: 'remote-model',
        uid: 'endpoint-uid',
        generation: 1,
        resourceVersion: '1',
        creationTimestamp: '',
      },
      spec: {
        modelClassRef: {
          apiVersion: 'models.memeloop.io/v1alpha1',
          kind: 'ModelClass',
          name: 'chat',
        },
        nodeId: 'worker-b',
        endpoint: 'gateway://worker-b',
      },
    };
    const boundRun = runResource('w1-run');
    boundRun.status = {
      phase: 'Pending',
      assignedModelEndpoint: {
        apiVersion: endpoint.apiVersion,
        kind: endpoint.kind,
        name: endpoint.metadata.name,
        uid: endpoint.metadata.uid,
      },
    };

    const handle = await driver.start({
      workload: modelWorkload,
      run: boundRun,
      modelEndpoint: endpoint,
      scriptSource: OK_SCRIPT,
    });
    expect((await handle.wait()).phase).toBe('Completed');
    expect(resolved).toBe(1);
  });

  it('cancel terminates a running loop with Cancelled', async () => {
    const driver = createInProcessLoopRuntimeDriver(fakeContext());
    const handle = await driver.start({
      workload: workloadResource('w1', { scriptReference: 'sha256:abc' }),
      run: runResource('w1-run'),
      scriptSource: `
        export default async function* s(ctx) {
          while (!ctx.isCancelled()) {
            await new Promise((r) => setTimeout(r, 5));
          }
          yield { type: 'message', data: 'stopped' };
        }
      `,
    });

    await new Promise((r) => setTimeout(r, 30));
    await handle.cancel();
    const outcome = await handle.wait();
    expect(outcome.phase).toBe('Cancelled');
  });
});
