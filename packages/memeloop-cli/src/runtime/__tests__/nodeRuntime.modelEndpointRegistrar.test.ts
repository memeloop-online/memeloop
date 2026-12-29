import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import type { ModelEndpointResource } from 'memeloop';

import { createNodeRuntime } from '../nodeRuntime.js';

function mkLLMProvider() {
  return {
    name: 'embed-test',
    model: 'embed-model',
    chat: async function*() {
      yield { type: 'text-delta' as const, content: 'ok', id: '1' };
    },
  };
}

interface RegistrarTestRuntime {
  stop(): Promise<void>;
  controlStore?: import('memeloop').ControlStore;
  modelEndpointRegistrar?: import('memeloop').ModelEndpointRegistrarHandle;
}

async function cleanup(runtime: RegistrarTestRuntime): Promise<void> {
  // NodeRuntime owns the controllers and SQLite dependencies it creates.
  // Exercise its public shutdown boundary so every controller is drained
  // before the owned ControlStore and conversation database are closed.
  await runtime.stop();
}

describe('createNodeRuntime model endpoint registration (plan 24.36)', () => {
  it('uses the same route limits for local compaction and model advertisements', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-cli-route-limits-'));
    let runtime: Awaited<ReturnType<typeof createNodeRuntime>> | undefined;
    try {
      runtime = await createNodeRuntime({
        dataDir,
        includeVscodeCli: false,
        workloadExecution: { enabled: false },
        modelGateway: { enabled: false },
        config: {
          defaultModelConfig: { providerId: 'local', modelId: 'small' },
          providers: [{
            providerType: 'openai-compatible',
            providerId: 'local',
            baseUrl: 'http://127.0.0.1:1/v1',
            models: [
              { modelId: 'small', wireModelId: 'wire-small', apiMode: 'chat-completions', limit: { context: 6000 } },
              { modelId: 'large', wireModelId: 'wire-large', apiMode: 'chat-completions', limit: { context: 64000, output: 4096 } },
            ],
            catalogProvider: {
              id: 'local',
              name: 'Local',
              env: [],
              models: [{
                id: 'small',
                name: 'Small',
                attachment: false,
                reasoning: false,
                toolCall: true,
                limit: { context: 32768, input: 0, output: 1024 },
              }],
            },
          }],
        },
      });
      expect(runtime.providerRegistry.resolve('local', 'small').limit).toEqual({ context: 6000, output: 1024 });
      expect(runtime.providerRegistry.resolve('local', 'large').limit).toEqual({ context: 64000, output: 4096 });
      await runtime.modelEndpointRegistrar!.refresh();
      const classes = await runtime.controlStore!.list({ apiVersion: 'models.memeloop.io/v1alpha1', kind: 'ModelClass' });
      expect(classes.items.map(item => item.spec)).toEqual(expect.arrayContaining([
        expect.objectContaining({ model: 'wire-small', contextWindow: 6000, maxOutputTokens: 1024 }),
        expect.objectContaining({ model: 'wire-large', contextWindow: 64000, maxOutputTokens: 4096 }),
      ]));
    } finally {
      if (runtime) {
        await cleanup(runtime);
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });

  it('advertises configured models and keeps endpoint health in the ControlStore', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-cli-modelreg-'));
    let runtime: RegistrarTestRuntime | undefined;
    const warnings: unknown[] = [];
    try {
      runtime = await createNodeRuntime({
        dataDir,
        llmProvider: mkLLMProvider() as never,
        includeVscodeCli: false,
        localNodeId: 'node-a',
        trustClass: 'restricted',
        // This contract exercises model registration only. Do not couple it
        // to host-specific cgroup/namespace availability on CI runners.
        workloadExecution: { enabled: false },
        logger: { warn: (_message, error) => warnings.push(error) },
        config: {
          providers: [{
            providerId: 'ollama',
            providerType: 'ollama',
            models: [{
              modelId: 'qwen2.5:7b',
              wireModelId: 'qwen2.5:7b',
              apiMode: 'chat-completions',
            }],
            catalogProvider: {
              id: 'ollama',
              name: 'Ollama',
              env: [],
              models: [{
                id: 'qwen2.5:7b',
                name: 'Qwen 2.5 7B',
                attachment: false,
                reasoning: false,
                toolCall: true,
                modalities: { input: ['text'], output: ['text'] },
                limit: { context: 32_768, output: 8192 },
              }],
            },
          }],
        },
      });

      expect(runtime.modelEndpointRegistrar).toBeDefined();

      // The registrar heartbeats asynchronously; wait for the first tick.
      let endpoints = await runtime.controlStore!.list({
        apiVersion: 'models.memeloop.io/v1alpha1',
        kind: 'ModelEndpoint',
      });
      for (let attempt = 0; attempt < 50 && endpoints.items.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        endpoints = await runtime.controlStore!.list({
          apiVersion: 'models.memeloop.io/v1alpha1',
          kind: 'ModelEndpoint',
        });
      }
      expect(endpoints.items).toHaveLength(1);
      const [endpoint] = endpoints.items as unknown as ModelEndpointResource[];
      expect(endpoint.spec).toMatchObject({ nodeId: 'node-a', trust: 'restricted' });
      expect(endpoint.status?.healthy).toBe(true);
      expect(endpoint.status?.heartbeat).toBeTruthy();

      const classes = await runtime.controlStore!.list({
        apiVersion: 'models.memeloop.io/v1alpha1',
        kind: 'ModelClass',
      });
      expect(classes.items).toHaveLength(1);
      expect(classes.items[0].spec).toMatchObject({
        provider: 'ollama',
        model: 'qwen2.5:7b',
        contextWindow: 32_768,
        maxOutputTokens: 8192,
        capabilities: { toolUse: true },
        modalities: ['text'],
      });

      await runtime.modelEndpointRegistrar!.stop();
      const afterStop = await runtime.controlStore!.list({
        apiVersion: 'models.memeloop.io/v1alpha1',
        kind: 'ModelEndpoint',
      });
      expect((afterStop.items[0] as unknown as ModelEndpointResource).status?.healthy).toBe(false);
    } finally {
      if (runtime) await cleanup(runtime);
      expect(warnings).toEqual([]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not register when disabled', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-cli-modelreg-off-'));
    let runtime: RegistrarTestRuntime | undefined;
    const warnings: unknown[] = [];
    try {
      runtime = await createNodeRuntime({
        dataDir,
        llmProvider: mkLLMProvider() as never,
        includeVscodeCli: false,
        modelEndpointRegistration: { enabled: false },
        workloadExecution: { enabled: false },
        logger: { warn: (_message, error) => warnings.push(error) },
        config: { providers: [] },
      });

      expect(runtime.modelEndpointRegistrar).toBeUndefined();
      const endpoints = await runtime.controlStore!.list({
        apiVersion: 'models.memeloop.io/v1alpha1',
        kind: 'ModelEndpoint',
      });
      expect(endpoints.items).toHaveLength(0);
    } finally {
      if (runtime) await cleanup(runtime);
      expect(warnings).toEqual([]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('never persists a non-serializable SDK model factory', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-cli-modelreg-factory-'));
    let runtime: RegistrarTestRuntime | undefined;
    const errors: unknown[] = [];
    try {
      runtime = await createNodeRuntime({
        dataDir,
        llmProvider: {
          name: 'factory-provider',
          model: () => ({ provider: 'sdk-object' }),
          chat: async function*() {
            yield { type: 'text-delta' as const, id: 'factory-delta', text: 'ok' };
            yield { type: 'finish' as const, finishReason: 'stop' };
          },
        },
        includeVscodeCli: false,
        logger: { warn: (_message, error) => errors.push(error) },
        modelGateway: { enabled: false },
        workloadExecution: { enabled: false },
      });

      await runtime.modelEndpointRegistrar!.refresh();
      const classes = await runtime.controlStore!.list({
        apiVersion: 'models.memeloop.io/v1alpha1',
        kind: 'ModelClass',
      });
      expect(classes.items).toHaveLength(1);
      expect(classes.items[0].spec).toMatchObject({
        provider: 'factory-provider',
        model: 'default',
      });
      expect(errors).toEqual([]);
      expect(() => structuredClone(classes.items[0])).not.toThrow();
    } finally {
      if (runtime) await cleanup(runtime);
      expect(errors).toEqual([]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
