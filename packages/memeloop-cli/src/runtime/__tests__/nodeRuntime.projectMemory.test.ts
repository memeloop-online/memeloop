import { type ILLMProvider, prepareAgentExecutionModelRequest, ProviderRegistry } from 'memeloop';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createNodeRuntime, type NodeRuntimeOptions } from '../nodeRuntime.js';

async function setup(options: Partial<NodeRuntimeOptions> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'cli-project-memory-'));
  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });
  writeFileSync(join(dataDir, 'memeloop.md'), 'Local project note\n');
  const chat = vi.fn<ILLMProvider['chat']>(async function*() {
    yield { type: 'text-delta', id: 'answer', text: 'Done' };
    yield { type: 'finish', finishReason: 'stop' };
  });
  const provider = { name: 'local-test', chat };
  const registry = new ProviderRegistry();
  registry.register({ ownerId: 'test', kind: 'host' }, provider, {
    models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }],
  });
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dataDir);
  try {
    const node = await createNodeRuntime({
      dataDir,
      localNodeId: 'local',
      includeVscodeCli: false,
      workloadExecution: { enabled: false },
      providerRegistry: registry,
      llmProvider: provider,
      config: {
        defaultModelConfig: { providerId: provider.name, modelId: 'model' },
        agents: [
          { id: 'legacy', name: 'Legacy', description: 'Legacy', systemPrompt: 'Legacy instructions' },
          {
            id: 'custom',
            description: 'Custom',
            systemPrompt: 'Obsolete instructions',
            agentFrameworkConfig: { prompts: [{ id: 'custom', role: 'system', text: 'Custom instructions' }] },
          },
        ],
      },
      ...options,
    });
    onTestFinished(() => node.stop());
    return { node, chat };
  } finally {
    cwd.mockRestore();
  }
}

it('projects local memory once after conversation overrides for both preview and a durable run', async () => {
  const { node, chat } = await setup();
  const builtin = node.agentDefinitions.find(definition => definition.id === 'memeloop:general-assistant')!;
  const memory = { role: 'system', content: '--- Project Memory ---\nLocal project note' };
  const cases = [
    { id: builtin.id, expected: builtin.agentFrameworkConfig!.prompts[0].text },
    { id: 'legacy', override: { plugins: [] }, expected: 'Legacy instructions' },
    { id: 'custom', override: { prompts: [{ id: 'edited', role: 'system', text: 'Edited instructions' }] }, expected: 'Edited instructions' },
    { id: 'legacy', override: { prompts: [] }, expected: undefined },
    { id: 'custom', expected: 'Custom instructions' },
  ];
  for (const [index, { id, override, expected }] of cases.entries()) {
    const { conversationId } = await node.runtime.createAgent({ definitionId: id, conversationId: `chat-${index}` });
    if (override) {
      await node.storage.appendLocalEvent({
        eventId: `edit-${index}`,
        kind: 'metadataPatch',
        conversationId,
        originNodeId: 'local',
        timestamp: Date.now(),
        patch: { instanceDelta: { agentFrameworkConfig: override } },
      });
    }
    const inputText = `Hello ${index}`;
    const preview = await prepareAgentExecutionModelRequest(node.context, { conversationId, inputText, stream: true, signal: new AbortController().signal });
    expect(preview.prepared.request.messages).toEqual([
      ...(expected ? [{ role: 'system', content: expected }, memory] : []),
      { role: 'user', content: inputText },
    ]);
    if (expected) {
      expect(preview.prepared.provenance[1]).toMatchObject({ source: 'prompt', promptPath: [{ id: 'cli:project-memory', fieldPaths: [] }] });
    }
    const { runId } = await node.runtime.sendMessage({ conversationId, message: inputText });
    await vi.waitFor(async () => {
      expect((await node.runtime.getRunStatus(runId))?.state).toBe('completed');
    }, { timeout: 5_000 });
    expect(chat).toHaveBeenCalledTimes(index + 1);
    expect(chat.mock.calls[index][0].messages).toEqual(preview.prepared.request.messages);
    expect(JSON.stringify(await node.storage.getAgentDefinition(id))).not.toContain('Local project note');
  }
  expect(JSON.stringify(node.agentDefinitions)).not.toContain('Local project note');
});

it.each(['', 'Injected note'])('honors an explicit projectMemory override (%s) instead of the cwd file', async projectMemory => {
  const { node } = await setup({ projectMemory });
  const definition = await node.context.resolveAgentDefinition!('legacy', { conversationId: 'new-conversation' });
  expect(definition?.agentFrameworkConfig?.prompts.map(prompt => prompt.text)).toEqual([
    'Legacy instructions',
    ...(projectMemory ? [`--- Project Memory ---\n${projectMemory}`] : []),
  ]);
});

it('does not leak the CLI working directory into live host definitions', async () => {
  const host = { id: 'host', name: 'Host', description: 'Host', systemPrompt: 'Host policy', tools: [], version: '1' };
  const { node } = await setup({ getAgentDefinition: async () => host });
  const resolved = await node.context.resolveAgentDefinition!(host.id, { conversationId: 'host-conversation' });
  expect(resolved?.agentFrameworkConfig?.prompts).toEqual([{ id: 'system', role: 'system', text: 'Host policy' }]);
  expect(host).not.toHaveProperty('agentFrameworkConfig');
});
