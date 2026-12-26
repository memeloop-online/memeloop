import { describe, expect, it, vi } from 'vitest';

import { AgentProfileRegistry } from '../agent/agentProfileRegistry.js';
import { ProviderRegistry } from '../llm/providerRegistry.js';
import { createMemeLoopRuntime } from '../runtime.js';
import { ToolApprovalBroker } from '../tools/approval.js';
import type { FullAgentStorage, IToolRegistry, WorkflowContext } from '../types.js';
import { AGENT_USER_MESSAGE_LIMITS } from '../userMessageAdmission.js';
import { createTestStorage } from './testStorage.js';

function baseStorage(): FullAgentStorage {
  return createTestStorage();
}

describe('createMemeLoopRuntime with runAgentToolLoop', () => {
  it.each(
    [
      { profileId: 'memeloop:plan', tool: 'file.write', host: 'allow', allowed: false },
      { profileId: 'memeloop:plan', tool: 'file.read', host: 'allow', allowed: true },
      { profileId: 'memeloop:plan', tool: 'file.read', host: 'deny', allowed: false },
      { profileId: 'memeloop:plan', tool: 'file.read', host: 'ask', allowed: false },
      { profileId: 'memeloop:build', tool: 'file.write', host: 'deny', allowed: false },
      { profileId: 'memeloop:build', tool: 'file.write', host: 'restricted', allowed: false },
    ] as const,
  )('enforces $profileId and the host independently for $tool (host=$host)', async ({ profileId, tool, host, allowed }) => {
    const storage = createTestStorage();
    const execute = vi.fn(async () => 'stubbed');
    const providers = new ProviderRegistry();
    let round = 0;
    providers.register({ ownerId: 'test', kind: 'host' }, {
      name: 'test',
      async *chat() {
        if (++round === 1) {
          yield { type: 'tool-call', toolCallId: 'child-call', toolName: tool, input: {} };
          yield { type: 'finish', finishReason: 'tool-calls' };
        } else {
          yield { type: 'finish', finishReason: 'stop' };
        }
      },
    }, { models: [{ modelId: 'test', wireModelId: 'test', apiMode: 'chat-completions' }] });
    const agentToolLoop: NonNullable<WorkflowContext['agentToolLoop']> = {};
    if (host === 'restricted') agentToolLoop.trustClass = host;
    else if (host !== 'allow') agentToolLoop.toolPermissions = { perAgent: { [profileId]: { default: host } } };
    const original = structuredClone(agentToolLoop);
    const toolApprovals = new ToolApprovalBroker({ runtimeId: 'test' });
    const asked: string[] = [];
    toolApprovals.onApprovalRequest(request => {
      asked.push(request.toolName);
      toolApprovals.resolveApproval({ ...request, decision: 'deny' });
    });
    const runtime = createMemeLoopRuntime({
      storage,
      localNodeId: 'test',
      runtimeId: 'test',
      toolApprovals,
      agentToolLoop,
      llmProvider: providers.get('test')!,
      modelProviderRegistry: providers,
      defaultModelConfig: { providerId: 'test', modelId: 'test' },
      tools: {
        registerTool: vi.fn(),
        getTool: name => name === tool ? execute : undefined,
        listTools: () => [tool],
        canCallFromScript: name => name === tool,
      },
    }, { allowEphemeralRunState: true });
    try {
      for await (const _ of runtime.runChildAgent({ profileId, prompt: 'test', conversationId: 'child' })) { /* drain */ }
      expect(asked).toEqual(host === 'ask' ? [tool] : []);
      expect(execute).toHaveBeenCalledTimes(allowed ? 1 : 0);
      const denial = host === 'ask' ? 'Tool approval denied' : 'Denied by tool permission';
      expect(storage.state.messages.find(message => message.role === 'tool')?.content).toContain(allowed ? 'stubbed' : denial);
      expect(agentToolLoop).toStrictEqual(original);
    } finally {
      await runtime.dispose();
      toolApprovals.dispose();
    }
  });

  it('runs registry-backed agent profiles through the runtime child-agent capability', async () => {
    const providerRegistry = new ProviderRegistry();
    providerRegistry.register(
      { ownerId: 'test/provider', kind: 'host' },
      {
        name: 'test-provider',
        chat: async function*() {
          yield { type: 'text-delta' as const, id: 'child-text', text: 'child-profile-ok' };
          yield { type: 'finish' as const, finishReason: 'stop' };
        },
      },
      {
        models: [{ modelId: 'test-model', wireModelId: 'test-model', apiMode: 'chat-completions' }],
      },
    );
    const runtime = createMemeLoopRuntime({
      storage: baseStorage(),
      llmProvider: providerRegistry.get('test-provider')!,
      modelProviderRegistry: providerRegistry,
      defaultModelConfig: { providerId: 'test-provider', modelId: 'test-model' },
      agentProfiles: new AgentProfileRegistry(),
      tools: {
        registerTool: vi.fn(),
        getTool: vi.fn(),
        hasTool: () => false,
        listTools: () => [],
      },
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      localNodeId: 'runtime-child-profile-node',
    }, { allowEphemeralRunState: true });

    const steps = [];
    for await (
      const step of runtime.runChildAgent({
        profileId: 'memeloop:build',
        prompt: 'build it',
        conversationId: 'runtime-child-profile-conversation',
      })
    ) steps.push(step);

    expect(steps).toContainEqual({
      type: 'message',
      data: { type: 'text-delta', id: 'child-text', text: 'child-profile-ok' },
    });
    await runtime.dispose();
  });

  it('sendMessage runs runAgentToolLoop and subscribers receive agent-step updates', async () => {
    const storage = baseStorage();
    const tools: IToolRegistry = {
      registerTool: vi.fn(),
      getTool: vi.fn(),
      listTools: vi.fn().mockReturnValue([]),
    };
    const ctx: WorkflowContext = {
      storage,
      llmProvider: {
        name: 'x',
        async chat() {
          return '';
        },
      },
      tools,
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      localNodeId: 'runtime-loop-node',
      conversationCancellation: new Set(),
      runAgentToolLoop: async function*() {
        yield { type: 'thinking' as const, data: { probe: true } };
      },
    };
    const runtime = createMemeLoopRuntime(ctx, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'def' });

    const updates: unknown[] = [];
    runtime.subscribeToUpdates(conversationId, (u) => updates.push(u));

    await runtime.sendMessage({ conversationId, message: 'hi' });

    for (let i = 0; i < 150; i += 1) {
      if (
        updates.some((u) => (u as { type?: string }).type === 'agent-step') &&
        updates.some((u) => (u as { type?: string }).type === 'agent-done')
      ) {
        break;
      }

      await new Promise((r) => setTimeout(r, 20));
    }
    expect(updates.some((u) => (u as { type?: string }).type === 'agent-step')).toBe(true);
    expect(updates.some((u) => (u as { type?: string }).type === 'agent-done')).toBe(true);
  });

  it('rejects a whole-message pending payload before persistence or provider execution', async () => {
    const storage = createTestStorage();
    const execute = vi.fn(async function*() {
      yield { type: 'message' as const, data: 'must not run' };
    });
    const runtime = createMemeLoopRuntime({
      storage,
      llmProvider: { name: 'unused', chat: vi.fn(async () => '') },
      tools: {
        registerTool: vi.fn(),
        getTool: vi.fn(),
        listTools: vi.fn().mockReturnValue([]),
      },
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      localNodeId: 'runtime-message-admission-node',
      runAgentToolLoop: execute,
    }, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'def' });
    const handle = await runtime.sendMessage({
      conversationId,
      message: '',
      userMessage: {
        content: '',
        metadata: {
          padding: 'x'.repeat(AGENT_USER_MESSAGE_LIMITS.canonicalMessageBytes),
        },
      },
    });

    let status = await runtime.getRunStatus(handle.runId);
    for (let attempt = 0; attempt < 100 && status?.state !== 'failed'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
      status = await runtime.getRunStatus(handle.runId);
    }
    expect(status).toMatchObject({
      state: 'failed',
      error: {
        code: 'USER_MESSAGE_TOO_LARGE',
        messageKey: 'agent.run.error.userMessageTooLarge',
        retryable: false,
      },
    });
    expect(storage.state.events.filter(event => event.kind === 'message')).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it('cancelAgent publishes cancellation without mutating the caller-owned set', async () => {
    const cancel = new Set<string>();
    const ctx: WorkflowContext = {
      storage: baseStorage(),
      llmProvider: {
        name: 'x',
        async chat() {
          return '';
        },
      },
      tools: {
        registerTool: vi.fn(),
        getTool: vi.fn(),
        listTools: vi.fn().mockReturnValue([]),
      },
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      localNodeId: 'runtime-cancel-node',
      conversationCancellation: cancel,
      runAgentToolLoop: async function*() {
        yield { type: 'message' as const, data: 'x' };
      },
    };
    const runtime = createMemeLoopRuntime(ctx, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'def' });
    const updates: unknown[] = [];
    runtime.subscribeToUpdates(conversationId, update => updates.push(update));
    await runtime.cancelAgent(conversationId);
    expect(cancel.has(conversationId)).toBe(false);
    expect(updates).toContainEqual({ type: 'cancelled', conversationId });
  });
});
