import { type ILLMProvider, planAgent, prepareAgentExecutionModelRequest, ProviderRegistry } from 'memeloop';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createNodeRuntime } from '../nodeRuntime.js';

it('applies conversation exclusions to real file calls on an existing registry-only plan role', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'cli-role-policy-'));
  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });
  writeFileSync(join(dataDir, 'note.txt'), 'fixture');
  const conversationId = 'existing-plan';
  const definitionId = 'memeloop:plan';
  let sequence = 0;
  const provider: ILLMProvider = {
    name: 'role-test',
    async *chat(request) {
      if (request.messages.at(-1)?.role === 'user') {
        yield { type: 'tool-call', toolCallId: `read-${++sequence}`, toolName: 'file.read', input: { path: 'note.txt' } };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        yield { type: 'text-delta', id: 'done', text: 'Done' };
        yield { type: 'finish', finishReason: 'stop' };
      }
    },
  };
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register({ ownerId: 'test', kind: 'host' }, provider, {
    models: [{ modelId: 'demo', wireModelId: 'demo', apiMode: 'chat-completions' }],
  });
  const node = await createNodeRuntime({
    dataDir,
    fileBaseDir: dataDir,
    localNodeId: 'local',
    projectMemory: '',
    includeVscodeCli: false,
    workloadExecution: { enabled: false },
    modelEndpointRegistration: { enabled: false },
    modelGateway: { routeLoops: false },
    providerRegistry,
    llmProvider: provider,
    agentToolLoop: { toolPermissions: { perAgent: { [definitionId]: planAgent.permissions } } },
    config: { agents: [], defaultModelConfig: { providerId: provider.name, modelId: 'demo' } },
  });
  onTestFinished(() => node.stop());
  expect(await node.storage.getAgentDefinition(definitionId)).toBeNull();
  expect(node.context.agentProfiles?.getAgentProfile(definitionId)?.permissions).toEqual(planAgent.permissions);
  const select = async (eventId: string, disabledTools: string[]) => {
    await node.storage.appendLocalEvent({
      kind: 'metadataPatch', conversationId, eventId, originNodeId: 'local', timestamp: Date.now(),
      patch: { definitionId, disabledTools, instanceDelta: { toolPolicy: { allowedTools: ['file.read'] } } },
    });
  };
  const read = async (id: string) => {
    const { runId } = await node.runtime.sendMessage({ conversationId, message: 'Read note.txt' });
    await vi.waitFor(async () => {
      expect((await node.runtime.getRunStatus(runId))?.state).toBe('completed');
    }, { timeout: 5_000 });
    const page = await node.storage.getFullContentMessagePage(conversationId, { limit: 32, maxBytes: 128 * 1024 });
    if (page.reset) throw new Error('Unexpected reset');
    return page.items.flatMap(message => message.parts).find(part => part.type === 'tool-result' && part.toolCallId === id);
  };
  await select('initial', []);
  expect(await read('read-1')).toMatchObject({ toolName: 'file.read', isError: false, result: expect.stringContaining('file.read note.txt') });
  await select('disable', ['file.read']);
  expect(await read('read-2')).toMatchObject({ toolName: 'file.read', isError: true, result: expect.stringContaining('not available') });
  const preview = await prepareAgentExecutionModelRequest(node.context, {
    conversationId, inputText: 'Read', stream: false, signal: new AbortController().signal,
  });
  expect(preview.prepared.acceptsCall('file.read')).toBe(false);
  expect(preview.prepared.executionTools.map(tool => tool.name)).not.toContain('file.read');
  expect(preview.definition.toolPolicy?.disabledTools).toContain('file.read');
  expect(preview.definition.permissions).toEqual(planAgent.permissions);
  expect(preview.definition).not.toHaveProperty('type');
  await select('enable', []);
  expect(await read('read-3')).toMatchObject({ toolName: 'file.read', isError: false, result: expect.stringContaining('file.read note.txt') });
});
