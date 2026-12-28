import { canonicalizeToolResult, createConversationTitleGenerator, type DetailReference, type ILLMProvider, ProviderRegistry, resolveAgentModelRoute } from 'memeloop';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createNodeRuntime } from '../nodeRuntime.js';

it('runs runChildAgent through the real workload scheduler and persists navigable child conversations', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'node-spawn-host-'));
  const chat = vi.fn<ILLMProvider['chat']>(async function*(request) {
    if (!request.conversationId) {
      yield { type: 'text-delta', id: 'title', text: 'Generated task title' };
      yield { type: 'finish', finishReason: 'stop' };
      return;
    }
    await runtime.storage.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'manual:' + request.conversationId,
      conversationId: request.conversationId,
      originNodeId: 'desktop',
      timestamp: Date.now(),
      patch: { title: 'Hand edited title' },
    });
    yield { type: 'text-delta', id: 'answer', text: 'Final delegated answer' };
    yield { type: 'finish', finishReason: 'stop' };
  });
  const provider: ILLMProvider = { name: 'test', chat };
  const registry = new ProviderRegistry();
  registry.register({ ownerId: 'test', kind: 'host' }, provider, { models: [{ modelId: 'test-model', wireModelId: 'test-model', apiMode: 'chat-completions' }] });
  const runtime = await createNodeRuntime({
    dataDir,
    localNodeId: 'desktop',
    includeVscodeCli: false,
    workloadExecution: { processIsolation: false },
    modelEndpointRegistration: { enabled: false },
    externalDrivers: { enabled: false },
    auditTelemetry: { enabled: false },
    llmProvider: provider,
    providerRegistry: registry,
    modelGateway: { enabled: false, routeLoops: false },
    config: {
      defaultModelConfig: { providerId: 'test', modelId: 'test-model' },
      agents: [{
        id: 'child-definition',
        name: 'Child',
        description: 'Test',
        workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
        contributions: { prompts: [] },
      }],
    },
  });
  let references: DetailReference[] = [];
  try {
    await runtime.runtime.createAgent({ conversationId: 'parent', definitionId: 'child-definition' });
    for (const retired of ['spawnAgent', 'task', 'remoteAgent']) expect(runtime.toolRegistry.getTool(retired)).toBeUndefined();
    const tool = runtime.toolRegistry.getTool('agent-delegate');
    if (typeof tool !== 'function') throw new Error('registered runChildAgent missing');
    const results: unknown[] = await Promise.all(
      [0, 1].map(async () => {
        const value: unknown = await tool({
          profileId: 'child-definition',
          prompt: 'First task line\nFull detailed task',
          background: false,
        }, { conversationId: 'parent' });
        return value;
      }),
    );
    references = results.map(result => {
      const canonical = canonicalizeToolResult(result);
      expect(canonical.isError, JSON.stringify(result)).toBe(false);
      expect(canonical.summary).toContain('Final delegated answer');
      expect(canonical.detailRef).toMatchObject({
        type: 'agent-run',
        conversationId: expect.stringMatching(/^looprun:default:spawn:/),
        title: 'Hand edited title',
        messageId: expect.any(String),
        runId: expect.any(String),
      });
      return canonical.detailRef!;
    });
    expect(new Set(references.map(ref => ref.conversationId)).size).toBe(2);
    for (const reference of references) {
      expect(await runtime.storage.getConversationMeta(reference.conversationId!)).toMatchObject({
        definitionId: 'child-definition',
        title: 'Hand edited title',
        isUserInitiated: false,
      });
      const page = await runtime.storage.getFullContentMessagePage(reference.conversationId!, { limit: 50, maxBytes: 256 * 1024 });
      expect(page.reset).toBe(false);
      if (page.reset) throw new Error('unexpected reset');
      expect(page.items.find(message => message.role === 'user')?.content).toBe('First task line\nFull detailed task');
      expect(page.items.find(message => message.messageId === reference.messageId)?.role).toBe('assistant');
    }
    for (const reference of references) {
      const eventId = 'result:' + reference.conversationId!;
      await runtime.storage.appendLocalEvent({
        kind: 'message',
        eventId,
        conversationId: 'parent',
        originNodeId: 'desktop',
        timestamp: Date.now(),
        message: {
          messageId: eventId,
          turnId: 'parent-turn',
          role: 'tool',
          content: 'Child result',
          parts: [{ type: 'tool-result', toolName: 'agent-delegate', result: 'Child result', detailRef: reference }],
        },
      });
    }
    expect(chat.mock.calls.some(([request]) => request.toolChoice === 'none' && request.maxOutputTokens === 128)).toBe(false);
  } finally {
    await runtime.stop();
  }
  const reopened = await createNodeRuntime({
    dataDir,
    localNodeId: 'desktop',
    includeVscodeCli: false,
    workloadExecution: { enabled: false },
    modelEndpointRegistration: { enabled: false },
    llmProvider: provider,
    providerRegistry: registry,
    modelGateway: { enabled: false, routeLoops: false },
    config: { agents: [] },
  });
  try {
    for (const reference of references) {
      expect(await reopened.storage.getConversationMeta(reference.conversationId!)).toMatchObject({ title: 'Hand edited title', definitionId: 'child-definition' });
    }
  } finally {
    await reopened.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 45_000);

it('creates and executes children before deferred free-model titles complete, preserving every manual title event', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'node-spawn-title-'));
  let releaseTitle!: () => void;
  const deferredTitle = new Promise<void>(resolve => {
    releaseTitle = resolve;
  });
  const titleCompletions: Promise<string>[] = [];
  const chat = vi.fn<ILLMProvider['chat']>(async function*(request) {
    if (request.logicalModelId === 'free') {
      expect(await runtime.storage.getConversationMeta(request.conversationId!)).toMatchObject({ title: 'First task line' });
      await deferredTitle;
      yield { type: 'text-delta', id: 'title', text: 'Generated small-model title' };
    } else {
      yield { type: 'text-delta', id: 'answer', text: 'Child finished before its title' };
    }
    yield { type: 'finish', finishReason: 'stop' };
  });
  const provider: ILLMProvider = { name: 'test', chat };
  const registry = new ProviderRegistry();
  registry.register({ ownerId: 'test', kind: 'host' }, provider, {
    models: ['main', 'free'].map(modelId => ({ modelId, wireModelId: modelId, apiMode: 'chat-completions' as const })),
  });
  const generate = createConversationTitleGenerator(async () => resolveAgentModelRoute(registry, { providerId: 'test', modelId: 'free' }));
  const runtime = await createNodeRuntime({
    dataDir,
    localNodeId: 'desktop',
    includeVscodeCli: false,
    workloadExecution: { processIsolation: false },
    modelEndpointRegistration: { enabled: false },
    externalDrivers: { enabled: false },
    auditTelemetry: { enabled: false },
    llmProvider: provider,
    providerRegistry: registry,
    modelGateway: { enabled: false, routeLoops: false },
    generateConversationTitle: input => {
      const result = generate(input);
      titleCompletions.push(result);
      return result;
    },
    config: {
      defaultModelConfig: { providerId: 'test', modelId: 'main' },
      agents: [{
        id: 'child-definition',
        name: 'Child',
        description: 'Test',
        workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
        contributions: { prompts: [] },
      }],
    },
  });
  try {
    await runtime.runtime.createAgent({ conversationId: 'parent', definitionId: 'child-definition' });
    const tool = runtime.toolRegistry.getTool('agent-delegate');
    if (typeof tool !== 'function') throw new Error('registered runChildAgent missing');
    const results = await Promise.all([0, 1, 2].map(async () =>
      canonicalizeToolResult(
        await tool({
          profileId: 'child-definition',
          prompt: 'First task line\nDetailed instructions',
          background: false,
        }, { conversationId: 'parent' }),
      )
    ));
    const ids = results.map(result => {
      expect(result.isError).toBe(false);
      expect(result.summary).toContain('Child finished before its title');
      expect(result.detailRef?.title).toBe('First task line');
      return result.detailRef!.conversationId!;
    });
    expect(titleCompletions).toHaveLength(3);
    for (const [index, title] of ['Hand edited while generating', 'First task line'].entries()) {
      await runtime.storage.appendLocalEvent({
        kind: 'metadataPatch',
        eventId: 'manual:' + ids[index],
        conversationId: ids[index],
        originNodeId: 'desktop',
        timestamp: Date.now(),
        patch: { title },
      });
    }
    releaseTitle();
    await Promise.all(titleCompletions);
    await vi.waitFor(async () => {
      expect((await runtime.storage.getConversationMeta(ids[2]))?.title).toBe('Generated small-model title');
    });
    expect((await runtime.storage.getConversationMeta(ids[0]))?.title).toBe('Hand edited while generating');
    expect((await runtime.storage.getConversationMeta(ids[1]))?.title).toBe('First task line');
    const titleRequests = chat.mock.calls.map(([request]) => request).filter(request => request.maxOutputTokens === 128);
    expect(titleRequests).toHaveLength(3);
    expect(titleRequests.every(request => request.logicalModelId === 'free' && request.toolChoice === 'none')).toBe(true);
  } finally {
    releaseTitle();
    await Promise.allSettled(titleCompletions);
    await runtime.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 45_000);
