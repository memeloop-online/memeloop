import { type ILLMProvider, type PortableLlmStreamPart, ProviderRegistry } from 'memeloop';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createCliAgentRunner } from '../../chat/types.js';
import type { WikiHost } from '../../knowledge/wikiManager.js';
import type { ToolPermissionConfig } from '../../config.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { createNodeRuntime, type NodeRuntimeOptions } from '../nodeRuntime.js';

async function setup(options: NodeRuntimeOptions = {}) {
  const storage = new SQLiteAgentStorage({ filename: ':memory:' });
  const node = await createNodeRuntime({
    storage,
    localNodeId: 'local',
    llmProvider: { name: 'test', chat: async () => 'ok' },
    includeVscodeCli: false,
    projectMemory: '',
    workloadExecution: { enabled: false },
    workerGateway: { enabled: false },
    modelEndpointRegistration: { enabled: false },
    modelGateway: { enabled: false, routeLoops: false },
    ...options,
  });
  onTestFinished(async () => {
    await node.stop();
    storage.close();
  });
  return node;
}

const names = ['run-tool-script', 'agent-delegate', 'local_wiki'];
const blocked = [...names, 'background-task-read'];
const cases: [string, ToolPermissionConfig | undefined, boolean][] = [
  ['omitted allowlist', {}, true],
  ['empty allowlist', { allowlist: [] }, false],
  ['blocklist wins', { allowlist: blocked, blocklist: blocked }, false],
];

it.each(cases)('enforces %s on default runtime tools', async (_, tools, allowed) => {
  const execute = vi.fn(async () => 'wiki-success');
  const wikiHost: WikiHost = {
    resolveConversationTools: async () => [{ name: 'local_wiki', description: 'test', parameters: { type: 'object' }, execute }],
    resolveWorkflowHookHandlers: async () => [],
  };
  const chat = vi.fn<ILLMProvider['chat']>(async function*(request): AsyncGenerator<PortableLlmStreamPart> {
    if (request.messages.at(-1)?.role === 'user') {
      for (const toolName of names) {
        // Probe denied delegation directly, but never start a child in the control turn.
        if (allowed && toolName === 'agent-delegate') continue;
        const input: Record<string, string> = toolName === 'run-tool-script'
          ? { source: 'export default async ({tools}) => ["script-success", await tools.call("local_wiki")]' }
          : {};
        yield { type: 'tool-call', toolName, toolCallId: toolName, input };
      }
      yield { type: 'finish', finishReason: 'tool-calls' };
    } else {
      yield { type: 'text-delta', id: 'done', text: 'done' };
      yield { type: 'finish', finishReason: 'stop' };
    }
  });
  const provider = { name: 'synthetic', chat };
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register({ kind: 'host', ownerId: 'test' }, provider, { models: [{ modelId: 'demo', wireModelId: 'demo', apiMode: 'chat-completions' }] });
  const node = await setup({
    wikiHost,
    llmProvider: provider,
    providerRegistry,
    config: { tools, defaultModelConfig: { providerId: provider.name, modelId: 'demo' } },
  });
  for (const id of ['agent-delegate', 'background-task-read', 'run-tool-script']) {
    expect(node.toolRegistry.listTools().includes(id), id).toBe(allowed);
    expect(node.toolRegistry.getTool(id) !== undefined).toBe(allowed);
  }
  const run = await createCliAgentRunner(node, 'chat');
  for await (const _step of run!({ conversationId: 'chat', message: 'Check available tools' })) { /* drain */ }
  const [first, next] = chat.mock.calls;
  expect(first[0].tools?.map(tool => tool.name) ?? []).toEqual(allowed ? ['run-tool-script'] : []);
  const result = JSON.stringify(next[0].messages.filter(message => message.role === 'tool'));
  if (allowed) {
    expect(result).toContain('script-success');
    expect(result).toContain('wiki-success');
    expect(result).not.toContain('error-text');
  } else {
    expect(result).toContain('Tool is not available for this turn: run-tool-script');
    expect(result).toContain('Tool is not available for this turn: agent-delegate');
    expect(result).toContain('No tool registered');
  }
  expect(execute).toHaveBeenCalledTimes(allowed ? 2 : 0);
});
