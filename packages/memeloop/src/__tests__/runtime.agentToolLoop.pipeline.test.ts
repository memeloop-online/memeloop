import { describe, expect, it, vi } from 'vitest';

import type { AgentModelConfig } from '../agent/types.js';
import { ProviderRegistry } from '../llm/providerRegistry.js';
import type { PortableLlmStreamPart } from '../llm/response.js';
import { createAgentToolLoopRunner } from '../loopAPI/agent-tool-loop/loop.js';
import { HookRegistry } from '../loopAPI/hooks/registry.js';
import { registerBuiltinLoops } from '../loopAPI/plugins/builtinLoopsPlugin.js';
import { LoopRegistryImpl } from '../loopAPI/registry.js';
import type { LoopScriptCheckpointStore } from '../loopAPI/types.js';
import { BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID } from '../loops/agent-agent-loop/builtinLoopSources.js';
import { BUILTIN_AGENT_TOOL_LOOP_DEFAULT_SCRIPT_ID } from '../loops/agent-tool-loop/builtinLoopSources.js';
import type { ControlLeaseIdentity } from '../orchestration/controlStore.js';
import { createMemeLoopRuntime } from '../runtime.js';
import type { ILLMProvider, IToolRegistry, WorkflowContext } from '../types.js';
import { createTestStorage, type TestStorage } from './testStorage.js';

function textDelta(text: string, id = 'test-text'): PortableLlmStreamPart {
  return { type: 'text-delta', id, text };
}

function updateError(update: unknown): string {
  const value = (update as { error?: unknown }).error;
  return typeof value === 'string' ? value : JSON.stringify(value ?? 'agent-error');
}

function withModelRoute(
  context: Omit<WorkflowContext, 'modelProviderRegistry' | 'defaultModelConfig'>,
  provider: ILLMProvider,
): WorkflowContext {
  const registry = new ProviderRegistry();
  const completeProvider: ILLMProvider = {
    ...provider,
    async *chat(request) {
      const result = await provider.chat(request);
      let finished = false;
      if (typeof result === 'string') {
        yield textDelta(result);
      } else if (Symbol.asyncIterator in Object(result)) {
        for await (const part of result as AsyncIterable<PortableLlmStreamPart>) {
          if (part.type === 'finish') finished = true;
          yield part;
        }
      } else {
        const part = result as PortableLlmStreamPart;
        if (part.type === 'finish') finished = true;
        yield part;
      }
      if (!finished) yield { type: 'finish', finishReason: 'stop' };
    },
  };
  registry.register(
    { ownerId: `test:${provider.name}`, kind: 'host' },
    completeProvider,
    { models: [{ modelId: 'test-model', wireModelId: 'test-model', apiMode: 'chat-completions' }] },
  );
  return {
    ...context,
    modelProviderRegistry: registry,
    defaultModelConfig: { providerId: provider.name, modelId: 'test-model' },
  };
}

/**
 * Ensures MemeLoopRuntime + createAgentToolLoopRunner (AgentToolLoop) runs LLM rounds and registry tools,
 * not only persisting user messages.
 */
describe('createMemeLoopRuntime + createAgentToolLoopRunner pipeline', () => {
  function buildContextWithEchoTool(): {
    context: WorkflowContext;
    storage: TestStorage;
    llmRounds: { value: number };
    requests: unknown[];
    toolCalls: { value: number };
  } {
    const llmRounds = { value: 0 };
    const requests: unknown[] = [];
    const toolCalls = { value: 0 };
    const llmProvider: ILLMProvider = {
      name: 'scripted',
      async *chat(request) {
        requests.push(JSON.parse(JSON.stringify(request)));
        llmRounds.value += 1;
        if (llmRounds.value === 1) {
          yield textDelta('<tool_use name="e2eEcho">{"text":"pipeline"}</tool_use>');
        } else {
          yield textDelta('assistant-final-after-tool');
        }
      },
    };
    const storage = createTestStorage(undefined, {
      getAgentDefinition: vi.fn().mockImplementation(async (definitionId: string) => ({
        id: definitionId,
        name: definitionId,
        description: 'Pipeline test agent',
        contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Use the echo tool when requested.' }] },
        toolPolicy: { allowedTools: ['e2eEcho'] },
        version: '1.0.0',
      })),
    });
    const tools: IToolRegistry = {
      registerTool: vi.fn(),
      getTool: vi.fn().mockImplementation((id: string) => {
        if (id === 'e2eEcho') {
          return async (args: Record<string, unknown>) => {
            toolCalls.value += 1;
            return { result: `echo:${String(args.text)}` };
          };
        }
        return undefined;
      }),
      listTools: vi.fn().mockReturnValue(['e2eEcho']),
    };
    const conversationCancellation = new Set<string>();
    const context: WorkflowContext = withModelRoute({
      storage,
      llmProvider,
      tools,
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      agentToolLoop: {
        textToolCallProtocolEnabled: true,
      },
      conversationCancellation,
      localNodeId: 'pipeline-node',
      hooks: new HookRegistry(),
    }, llmProvider);
    const runLocal = createAgentToolLoopRunner(context);
    context.runAgentToolLoop = runLocal;
    return { context, storage, llmRounds, requests, toolCalls };
  }

  it('projects live phases before tool dispatch and resets provider usage on the next call', async () => {
    const { context, toolCalls } = buildContextWithEchoTool();
    const run = context.runAgentToolLoop!;
    const observations: unknown[] = [];
    context.runAgentToolLoop = async function*(input) {
      const sample = async () => {
        const status = await runtime.getRunStatus(input.runId!);
        observations.push([status?.progress, toolCalls.value]);
      };
      for await (const step of run(input)) {
        yield step;
        await sample();
        if (step.type === 'thinking' && observations.length === 1) {
          yield { type: 'message', data: { type: 'reasoning-delta', text: 'private reasoning', id: 'private' } };
          await sample();
        }
        if (step.type === 'message' && !toolCalls.value && (step.data as PortableLlmStreamPart).type === 'text-delta') {
          yield { type: 'message', data: { type: 'usage', outputTokens: 43, reasoningTokens: 7 } };
        }
      }
    };
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    try {
      const { conversationId } = await runtime.createAgent({ definitionId: 'memeloop:general-assistant' });
      const { runId } = await runtime.sendMessage({ conversationId, message: 'use echo' });
      await vi.waitFor(async () => {
        expect((await runtime.getRunStatus(runId))?.state).toBe('completed');
      });
      expect(observations.slice(0, 2)).toEqual([[{ phase: 'waiting' }, 0], [{ phase: 'generating' }, 0]]);
      expect(observations).toContainEqual([{ phase: 'tool', outputTokens: 43 }, 0]);
      expect(observations).toContainEqual([{ phase: 'waiting' }, 1]);
      expect(JSON.stringify(observations)).not.toMatch(/private|reasoning|pipeline/);
      expect(await runtime.getRunStatus(runId)).not.toHaveProperty('progress');
    } finally {
      await runtime.dispose();
    }
  });

  it('pins the selected peer through tool calls and distinguishes a changed owner from an acknowledgement retry', async () => {
    const { context, requests, toolCalls } = buildContextWithEchoTool();
    const selection = { ownerPeerId: 'windows', providerId: 'scripted', modelId: 'test-model', parameters: { temperature: 0.3 } };
    const original = { ...selection, parameters: { ...selection.parameters } };
    const local = context.modelProviderRegistry!.resolve(selection.providerId, selection.modelId);
    const resolvePeer = vi.fn(async (config: AgentModelConfig) => ({
      ...local,
      ownerPeerId: config.ownerPeerId,
      remote: true,
      parameters: config.parameters ?? {},
    }));
    context.resolvePeerModelRoute = resolvePeer;
    context.preflightAgentRun = vi.fn(async () => {
      throw new Error('local provider used');
    });
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'memeloop:general-assistant' });
    const request = { conversationId, message: 'use echo', requestId: 'pinned', modelConfig: selection };
    const pending = runtime.sendMessage(request);
    selection.ownerPeerId = 'mac';
    selection.parameters.temperature = 0.9;
    const first = await pending;
    await vi.waitFor(async () => {
      expect((await runtime.getRunStatus(first.runId))?.state).toBe('completed');
    });
    expect(toolCalls.value).toBe(1);
    expect(requests).toMatchObject([{ temperature: 0.3 }, { temperature: 0.3 }]);
    expect(resolvePeer).toHaveBeenCalledWith(original, conversationId);
    expect(await runtime.sendMessage({ ...request, modelConfig: original })).toEqual(first);
    await expect(runtime.sendMessage(request)).rejects.toThrow();
    expect(resolvePeer).toHaveBeenCalledTimes(1);
    const next = await runtime.continueConversation({ conversationId, modelConfig: selection });
    await vi.waitFor(async () => {
      expect((await runtime.getRunStatus(next.runId))?.state).toBe('completed');
    });
    expect(resolvePeer).toHaveBeenLastCalledWith(selection, conversationId);
    expect(requests[2]).toMatchObject({ temperature: 0.9 });
    await runtime.dispose();
  });

  it('delivers the background prompt and all results at the model tail without submitting another user prompt', async () => {
    const { context, storage, requests } = buildContextWithEchoTool();
    const submitted = vi.fn(async () => ({ allowed: true }));
    const started = vi.fn(async () => ({ allowed: true }));
    const hooks = context.hooks as HookRegistry;
    hooks.registerOwnedHook('UserPromptSubmit', submitted);
    hooks.registerOwnedHook('AgentStart', started);
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'memeloop:general-assistant' });
    const first = await runtime.sendMessage({ conversationId, message: 'please use echo' });
    await vi.waitFor(async () => {
      expect((await runtime.getRunStatus(first.runId))?.state).toBe('completed');
    });
    const prefix = structuredClone(storage.state.messages);
    const occurrenceId = 'background:joined';
    expect(
      await runtime.deliverBackgroundEvent({
        conversationId,
        occurrenceId,
        prompt: 'compare both jobs',
        results: [
          { taskId: 'one', label: 'first', result: { ok: true, summary: 'works', exitCode: 0 } },
          { taskId: 'two', label: 'second', result: { ok: false, summary: 'failed', exitCode: 7, detailRef: 'log:two' } },
        ],
      }),
    ).toBe(true);
    await vi.waitFor(() => {
      expect(storage.state.messages.at(-1)).toMatchObject({ role: 'assistant', turnId: occurrenceId });
    });
    expect(storage.state.messages.slice(0, prefix.length)).toEqual(prefix);
    const tail = storage.state.messages.slice(prefix.length);
    expect(tail).toMatchObject([
      { role: 'agent', turnId: occurrenceId, messageId: occurrenceId, metadata: { workflowInput: 'background', occurrenceId } },
      { role: 'assistant', turnId: occurrenceId },
    ]);
    const request = requests.at(-1) as { messages: { content: string }[] };
    expect(request.messages.at(-1)?.content).toBe(tail[0].content);
    for (const text of ['not a message from the user', 'compare both jobs', 'works', 'failed', '"exitCode":7', 'log:two']) {
      expect(tail[0].content).toContain(text);
    }
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(started).toHaveBeenCalledTimes(2);
    await runtime.dispose();
  });

  it('continues a completed turn with saved tool results and no synthetic user message', async () => {
    const { context, storage, llmRounds, requests, toolCalls } = buildContextWithEchoTool();
    context.runAgentToolLoop = createAgentToolLoopRunner(context);
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'memeloop:general-assistant' });
    await expect(runtime.continueConversation({ conversationId, requestId: 'empty-continue' })).rejects.toThrow('conversation_continue_unavailable');
    const first = await runtime.sendMessage({ conversationId, message: 'please use echo', requestId: 'original' });
    await vi.waitFor(async () => {
      expect((await runtime.getRunStatus(first.runId))?.state).toBe('completed');
    });
    expect(toolCalls.value).toBe(1);
    expect(llmRounds.value).toBe(2);
    const continued = await runtime.continueConversation({ conversationId, requestId: 'continue-once' });
    expect(continued.turnId).toBe(first.turnId);
    expect(continued.runId).not.toBe(first.runId);
    await vi.waitFor(async () => {
      expect((await runtime.getRunStatus(continued.runId))?.state).toBe('completed');
    });
    expect(toolCalls.value).toBe(1);
    expect(llmRounds.value).toBe(3);
    expect(JSON.stringify(requests[2])).toContain('echo:pipeline');
    expect(JSON.stringify(requests[2])).toContain('please use echo');
    expect(storage.state.messages.filter(message => message.role === 'user')).toHaveLength(1);
    expect(await runtime.continueConversation({ conversationId, requestId: 'continue-once' })).toEqual(continued);
    expect(llmRounds.value).toBe(3);
    const completedContinuation = await runtime.continueConversation({ conversationId, requestId: 'continue-completed' });
    await vi.waitFor(async () => {
      expect((await runtime.getRunStatus(completedContinuation.runId))?.state).toBe('completed');
    });
    expect(toolCalls.value).toBe(1);
    expect(llmRounds.value).toBe(4);
    expect(storage.state.messages.filter(message => message.role === 'user')).toHaveLength(1);
  });

  it('continues a legacy completed run whose last saved message is a tool result', async () => {
    const { context, storage, llmRounds, requests, toolCalls } = buildContextWithEchoTool();
    context.runAgentToolLoop = createAgentToolLoopRunner(context);
    const run = context.runAgentToolLoop;
    let legacyRun = true;
    context.runAgentToolLoop = async function*(input) {
      for await (const step of run(input)) {
        if (legacyRun && storage.state.messages.at(-1)?.role === 'tool') {
          legacyRun = false;
          return;
        }
        yield step;
      }
    };
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'memeloop:general-assistant' });
    const old = await runtime.sendMessage({ conversationId, message: 'please use echo', requestId: 'legacy' });
    await vi.waitFor(async () => {
      expect((await runtime.getRunStatus(old.runId))?.state).toBe('completed');
    });
    expect(storage.state.messages.at(-1)?.role).toBe('tool');
    // Legacy text-tool protocol persisted only assistant text, with tool
    // results already carrying the deterministic call identity.
    for (const message of storage.state.messages) {
      if (message.role === 'assistant') message.parts = message.parts.filter(part => part.type !== 'tool-call');
    }
    const continued = await runtime.continueConversation({ conversationId, requestId: 'legacy-continue' });
    await vi.waitFor(async () => {
      expect((await runtime.getRunStatus(continued.runId))?.state).toBe('completed');
    });
    expect(continued.turnId).toBe(old.turnId);
    expect(llmRounds.value).toBe(2);
    expect(toolCalls.value).toBe(1);
    expect(JSON.stringify(requests[1])).toContain('echo:pipeline');
    expect(storage.state.messages.filter(message => message.role === 'user')).toHaveLength(1);
    expect(storage.getMessagePage).toHaveBeenCalledWith(conversationId, { limit: 1, maxBytes: 262144 });
  });

  it('sendMessage runs AgentToolLoop tool loop and persists user, tool, and assistant messages', async () => {
    const { context, storage, llmRounds } = buildContextWithEchoTool();
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({
      definitionId: 'memeloop:general-assistant',
    });

    const settled = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        reject(new Error('agent-done timeout'));
      }, 15_000);
      const off = runtime.subscribeToUpdates(conversationId, (u) => {
        if ((u as { type?: string }).type === 'agent-done') {
          clearTimeout(t);
          off();
          resolve();
        }
        if ((u as { type?: string }).type === 'agent-error') {
          clearTimeout(t);
          off();
          reject(new Error(updateError(u)));
        }
      });
      void runtime.sendMessage({ conversationId, message: 'please use echo' });
    });

    await settled;

    expect(llmRounds.value).toBe(2);
    const calls = storage.state.messages.map(message => message.role);
    expect(calls).toContain('user');
    expect(calls).toContain('tool');
    expect(calls).toContain('assistant');
    const contents = storage.state.messages.map(message => message.content);
    expect(contents.some((c) => c.includes('assistant-final-after-tool'))).toBe(true);
    expect(contents.some((c) => c.includes('echo:pipeline') || c.includes('e2eEcho'))).toBe(true);
  });

  it('createAgent with initialMessage runs AgentToolLoop when runAgentToolLoop is set', async () => {
    const { context, storage, llmRounds } = buildContextWithEchoTool();
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({
      definitionId: 'memeloop:general-assistant',
      initialMessage: 'start',
    });

    for (let i = 0; i < 300; i += 1) {
      const page = await storage.getFullContentMessagePage(conversationId, {
        direction: 'forward',
        limit: 50,
        maxBytes: 256 * 1024,
      });
      if (page.reset) throw new Error('unexpected message page reset');
      const msgs = page.items;
      if (msgs.some((m) => m.role === 'assistant')) {
        break;
      }
      if (i === 299) {
        throw new Error('expected assistant message after initialMessage createAgent');
      }

      await new Promise((r) => setTimeout(r, 50));
    }

    expect(llmRounds.value).toBeGreaterThanOrEqual(1);
  });

  it('uses the current provider route and default for each turn in the same runtime', async () => {
    const { context, storage } = buildContextWithEchoTool();
    const requests: Array<[string, string]> = [];
    const provider: ILLMProvider = {
      name: 'provider',
      async *chat(request) {
        requests.push([request.logicalModelId, request.wireModelId]);
        yield textDelta(`Reply from ${request.wireModelId}`);
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    function bindings(modelId: string, wireModelId: string) {
      const registry = new ProviderRegistry();
      registry.register(
        { ownerId: 'test', kind: 'host' },
        provider,
        { models: [{ modelId, wireModelId, apiMode: 'responses' }] },
      );
      return { modelProviderRegistry: registry, defaultModelConfig: { providerId: provider.name, modelId } };
    }
    let current = bindings('old-model', 'old-wire-id');
    const runtime = createMemeLoopRuntime({
      ...context,
      ...current,
      runAgentToolLoop: undefined,
      resolveModelBindings: async () => current,
    }, { allowEphemeralRunState: true });
    try {
      const { conversationId } = await runtime.createAgent({ definitionId: 'memeloop:general-assistant' });
      await runtime.sendMessage({ conversationId, message: 'First turn' });
      await vi.waitFor(() => {
        expect(storage.state.messages.some(message => message.content === 'Reply from old-wire-id')).toBe(true);
      });
      current = bindings('new-model', 'new-wire-id');
      await runtime.sendMessage({ conversationId, message: 'Second turn' });
      await vi.waitFor(() => {
        expect(storage.state.messages.some(message => message.content === 'Reply from new-wire-id')).toBe(true);
      });
      expect(requests).toEqual([['old-model', 'old-wire-id'], ['new-model', 'new-wire-id']]);
    } finally {
      await runtime.dispose();
    }
  });

  it('runs a profile-selected loop and installs profile plugins when no runAgentToolLoop is injected', async () => {
    const toolsById = new Map<string, unknown>();
    const llmRounds = { value: 0 };
    const llmProvider: ILLMProvider = {
      name: 'scripted',
      async *chat() {
        llmRounds.value += 1;
        if (llmRounds.value === 1) {
          yield textDelta('<tool_use name="profileEcho">{"text":"profile"}</tool_use>');
        } else {
          yield textDelta('profile-final-after-tool');
        }
      },
    };
    const storage = createTestStorage(undefined, {
      getAgentDefinition: vi.fn().mockImplementation(async (id: string) => ({
        id,
        name: 'Profile Runtime',
        description: 'Profile runtime test',
        contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Use profile tools when needed.' }] },
        toolPolicy: { allowedTools: ['profileEcho'] },
        workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
        extensions: [{ id: 'test:profile-echo' }],
        version: '1.0.0',
      })),
    });
    const messageLog = storage.state.messages;
    const tools: IToolRegistry = {
      registerTool: vi.fn().mockImplementation((id: string, implementation: unknown) => {
        toolsById.set(id, implementation);
      }),
      getTool: vi.fn().mockImplementation((id: string) => toolsById.get(id)),
      listTools: vi.fn().mockImplementation(() => [...toolsById.keys()]),
    };
    const loopRegistry = new LoopRegistryImpl();
    registerBuiltinLoops(loopRegistry);
    const context: WorkflowContext = withModelRoute({
      storage,
      llmProvider,
      tools,
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      agentToolLoop: { textToolCallProtocolEnabled: true },
      localNodeId: 'profile-node',
      loopRegistry,
    }, llmProvider);
    loopRegistry.registerPlugin({
      id: 'test:profile-echo',
      targetLoopId: 'agent-tool-loop',
      install: target => {
        const registry = target.toolRegistry as IToolRegistry;
        registry.registerTool('profileEcho', async (args: Record<string, unknown>) => ({
          result: `profile:${String(args.text)}`,
        }));
        return undefined;
      },
    });

    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'profile:runtime' });

    const settled = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('agent-done timeout'));
      }, 15_000);
      const off = runtime.subscribeToUpdates(conversationId, update => {
        if ((update as { type?: string }).type === 'agent-done') {
          clearTimeout(timeout);
          off();
          resolve();
        }
        if ((update as { type?: string }).type === 'agent-error') {
          clearTimeout(timeout);
          off();
          reject(new Error(updateError(update)));
        }
      });
      void runtime.sendMessage({ conversationId, message: 'please use profile echo' });
    });

    await settled;

    expect(tools.registerTool).not.toHaveBeenCalled();
    expect(toolsById.size).toBe(0);
    expect(llmRounds.value).toBe(2);
    expect(messageLog.map(message => message.role)).toEqual(expect.arrayContaining(['user', 'tool', 'assistant']));
    expect(messageLog.some(message => message.content.includes('profile-final-after-tool')))
      .toBe(true);
    await runtime.dispose();
    expect(toolsById.size).toBe(0);
  });

  it('runs a builtin AGENT_TOOL_LOOP .mjs script through createMemeLoopRuntime', async () => {
    const loopRegistry = new LoopRegistryImpl();
    registerBuiltinLoops(loopRegistry);
    const llmProvider: ILLMProvider = {
      name: 'scripted-agent-tool-loop-script',
      async *chat() {
        yield textDelta('agent-tool-loop-script-final');
      },
    };
    const storage = createTestStorage(undefined, {
      getAgentDefinition: vi.fn().mockImplementation(async (definitionId: string) => ({
        id: definitionId,
        name: 'LLM IO Script',
        description: 'LLM IO Script',
        workflow: { kind: 'builtin', id: BUILTIN_AGENT_TOOL_LOOP_DEFAULT_SCRIPT_ID },
        contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'scripted' }] },
        toolPolicy: { allowedTools: [] },
        version: '1.0.0',
      })),
    });
    const messageLog = storage.state.messages;
    const tools: IToolRegistry = {
      registerTool: vi.fn(),
      getTool: vi.fn(),
      listTools: vi.fn().mockReturnValue([]),
    };
    const context: WorkflowContext = withModelRoute({
      storage,
      llmProvider,
      tools,
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      agentToolLoop: {},
      localNodeId: 'script-node',
      loopRegistry,
    }, llmProvider);

    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'profile:agent-tool-loop-script' });
    const settled = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('agent-tool-loop script timeout'));
      }, 15_000);
      const off = runtime.subscribeToUpdates(conversationId, update => {
        if ((update as { type?: string }).type === 'agent-done') {
          clearTimeout(timeout);
          off();
          resolve();
        }
        if ((update as { type?: string }).type === 'agent-error') {
          clearTimeout(timeout);
          off();
          reject(new Error(updateError(update)));
        }
      });
      void runtime.sendMessage({ conversationId, message: 'run scripted llm io' });
    });

    await settled;

    expect(messageLog.some(message => message.content.includes('agent-tool-loop-script-final'))).toBe(true);
  });

  it('lets an inline workflow run a child through the runtime tool facade', async () => {
    const loopRegistry = new LoopRegistryImpl();
    registerBuiltinLoops(loopRegistry);
    const llmProvider: ILLMProvider = {
      name: 'scripted-child',
      async *chat() {
        yield textDelta('child-result');
      },
    };
    const source = `
      export default async function run(ctx) {
        const result = await ctx.tools.call('agent-delegate', { profileId: 'profile:child', prompt: ctx.input.message, conversationId: 'child-conversation' });
        ctx.finish('parent:' + result.text);
      }
    `;
    const storage = createTestStorage(undefined, {
      getAgentDefinition: vi.fn().mockImplementation(async (definitionId: string) => {
        if (definitionId === 'profile:parent') {
          return {
            id: 'profile:parent',
            name: 'Parent',
            description: 'Parent',
            workflow: { kind: 'source', source, name: 'runtime-parent.mjs' },
            contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'parent' }] },
            toolPolicy: { allowedTools: [] },
            version: '1.0.0',
          };
        }
        if (definitionId === 'profile:child') {
          return {
            id: 'profile:child',
            name: 'Child',
            description: 'Child',
            workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
            contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'child' }] },
            toolPolicy: { allowedTools: [] },
            version: '1.0.0',
          };
        }
        return null;
      }),
    });
    const messageLog = storage.state.messages;
    const tools: IToolRegistry = {
      registerTool: vi.fn(),
      getTool: vi.fn(),
      listTools: vi.fn().mockReturnValue([]),
    };
    const context: WorkflowContext = withModelRoute({
      storage,
      llmProvider,
      tools,
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      agentToolLoop: {},
      loopScriptPolicy: {
        allowSource: true,
        scriptLoadGate: { admitScriptLoad: () => ({ allowed: true, trustClass: 'trusted' as const }) },
      },
      localNodeId: 'parent-node',
      loopRegistry,
    }, llmProvider);

    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'profile:parent' });
    const settled = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('inline workflow timeout'));
      }, 15_000);
      const off = runtime.subscribeToUpdates(conversationId, update => {
        if ((update as { type?: string }).type === 'agent-done') {
          clearTimeout(timeout);
          off();
          resolve();
        }
        if ((update as { type?: string }).type === 'agent-error') {
          clearTimeout(timeout);
          off();
          reject(new Error(updateError(update)));
        }
      });
      void runtime.sendMessage({ conversationId, message: 'delegate' });
    });

    await settled;

    expect(messageLog.some(message => message.content.includes('child-result'))).toBe(true);
  });

  it('runs the bundled quality-gate agent-agent-loop script through createMemeLoopRuntime', async () => {
    const loopRegistry = new LoopRegistryImpl();
    registerBuiltinLoops(loopRegistry);
    const llmProvider: ILLMProvider = {
      name: 'scripted-bundled-child',
      async *chat(request) {
        const requestRecord = request as { conversationId?: string };
        const conversationId = typeof requestRecord.conversationId === 'string' ? requestRecord.conversationId : '';
        if (conversationId.includes(':review:')) {
          yield textDelta('APPROVED\nready');
          return;
        }
        yield textDelta(`child-result:${conversationId}`);
      },
    };
    const storage = createTestStorage(undefined, {
      getAgentDefinition: vi.fn().mockImplementation(async (definitionId: string) => {
        if (definitionId === 'profile:parent-bundled') {
          return {
            id: 'profile:parent-bundled',
            name: 'Parent Bundled',
            description: 'Parent bundled',
            workflow: { kind: 'builtin', id: BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID },
            metadata: { workers: ['profile:child-a'], reviewers: ['profile:child-b'] },
            contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'parent' }] },
            toolPolicy: { allowedTools: [] },
            version: '1.0.0',
          };
        }
        if (definitionId === 'profile:child-a' || definitionId === 'profile:child-b') {
          return {
            id: definitionId,
            name: definitionId,
            description: definitionId,
            workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
            contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'child' }] },
            toolPolicy: { allowedTools: [] },
            version: '1.0.0',
          };
        }
        return null;
      }),
    });
    const messageLog = storage.state.messages;
    const checkpointValues = new Map<string, unknown>();
    const checkpointFences = new Map<string, ControlLeaseIdentity>();
    let nextCheckpointFenceEpoch = 0;
    const loopCheckpoints: LoopScriptCheckpointStore = {
      saveCheckpoint: async (conversationId, key, result, options = {}) => {
        const fence = options.leasePrecondition;
        if (fence) {
          const current = checkpointFences.get(fence.name);
          if (
            !current || current.holder !== fence.holder || current.leaseId !== fence.leaseId || current.epoch !== fence.epoch
          ) throw new Error('checkpoint fence is stale');
        }
        checkpointValues.set(`${conversationId}:${key}`, structuredClone(result));
      },
      loadCheckpoint: async <T>(conversationId: string, key: string) => {
        const result = checkpointValues.get(`${conversationId}:${key}`);
        return result === undefined ? undefined : structuredClone(result) as T;
      },
      checkpointFenceStore: {
        async acquireCheckpointFence(runId, holder) {
          const name = `pipeline-checkpoint-fence/${runId}`;
          if (checkpointFences.has(name)) throw new Error('checkpoint fence is already held');
          const fence = {
            name,
            holder,
            leaseId: `pipeline-checkpoint-fence-${nextCheckpointFenceEpoch + 1}`,
            epoch: String(++nextCheckpointFenceEpoch),
          };
          checkpointFences.set(name, fence);
          return fence;
        },
        async renewCheckpointFence(fence) {
          const current = checkpointFences.get(fence.name);
          if (!current || current.leaseId !== fence.leaseId || current.epoch !== fence.epoch) {
            throw new Error('checkpoint fence is stale');
          }
          return { ...current };
        },
        async releaseCheckpointFence(fence) {
          const current = checkpointFences.get(fence.name);
          if (current?.leaseId === fence.leaseId && current.epoch === fence.epoch) checkpointFences.delete(fence.name);
        },
      },
    };
    const tools: IToolRegistry = {
      registerTool: vi.fn(),
      getTool: vi.fn(),
      listTools: vi.fn().mockReturnValue([]),
    };
    const context: WorkflowContext = withModelRoute({
      storage,
      llmProvider,
      tools,
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      agentToolLoop: {},
      localNodeId: 'bundled-parent-node',
      loopRegistry,
      loopCheckpoints,
    }, llmProvider);

    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const { conversationId } = await runtime.createAgent({ definitionId: 'profile:parent-bundled' });
    const settled = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('bundled agent-agent-loop timeout'));
      }, 15_000);
      const off = runtime.subscribeToUpdates(conversationId, update => {
        if ((update as { type?: string }).type === 'agent-done') {
          clearTimeout(timeout);
          off();
          resolve();
        }
        if ((update as { type?: string }).type === 'agent-error') {
          clearTimeout(timeout);
          off();
          reject(new Error(updateError(update)));
        }
      });
      void runtime.sendMessage({ conversationId, message: 'delegate bundled' });
    });

    await settled;

    expect(
      messageLog.some(message => message.content.includes('child-result:') && message.content.includes(':work:1:0')),
    ).toBe(true);
    expect(messageLog.some(message => message.content.includes('APPROVED'))).toBe(true);
  });
});
