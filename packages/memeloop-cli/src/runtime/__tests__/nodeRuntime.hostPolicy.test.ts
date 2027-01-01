import { type ILLMProvider, type PortableLlmStreamPart, ProviderRegistry } from 'memeloop';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createCliAgentRunner } from '../../chat/types.js';
import type { ToolPermissionConfig } from '../../config.js';
import type { WikiHost } from '../../knowledge/wikiManager.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import type { LocalToolApprovalBroker } from '../localToolExecution.js';
import { createNodeRuntime, type NodeRuntimeOptions } from '../nodeRuntime.js';

async function setup(options: NodeRuntimeOptions = {}) {
  const storage = new SQLiteAgentStorage({ filename: ':memory:' });
  const node = await createNodeRuntime({
    storage,
    localNodeId: 'local',
    llmProvider: { name: 'test', chat: async () => 'ok' },
    includeVscodeCli: false,
    projectMemory: '',
    modelGateway: { enabled: false, routeLoops: false },
    ...options,
  });
  onTestFinished(async () => {
    await node.stop();
    storage.close();
  });
  return node;
}

const write = { toolId: 'file-write', conversationId: 'chat', parameters: { path: 'notes.txt', content: 'hello' } };
const admission = {
  defaultAction: 'deny',
  rules: [{ toolPattern: 'file-*', effects: ['update'], action: 'require-approval' }],
} satisfies NonNullable<NodeRuntimeOptions['toolPolicy']>['admission'];
const grant = { approvalId: 'approval-1', actor: 'reviewer', decision: 'allow', decidedAt: '2026-01-01T00:00:00Z' } as const;

it.each(['restricted', 'quarantine'] as const)('denies ordinary tools by default on a %s node', async trustClass => {
  const { context } = await setup({ trustClass });
  expect(context.tools.getTool(write.toolId)).toBeTypeOf('function');
  expect(await context.hooks!.executeHooks('PreToolUse', context, write)).toMatchObject({ allowed: false });
});

it('requires a trusted broker for an approval-only local call', async () => {
  const { context } = await setup({ toolPolicy: { admission } });
  expect(await context.hooks!.executeHooks('PreToolUse', context, write)).toMatchObject({
    allowed: false,
    reason: 'No trusted tool approval broker configured',
  });
});

it('checks the current effect and schema before approval and rejects invalid evidence', async () => {
  const requestApproval = vi.fn<LocalToolApprovalBroker['requestApproval']>()
    .mockResolvedValueOnce({ ...grant, actor: ' ' })
    .mockResolvedValueOnce({ ...grant, decidedAt: 'invalid' })
    .mockResolvedValueOnce(grant);
  const { context } = await setup({ toolPolicy: { admission, approvalBroker: { requestApproval } } });
  const check = (data: Record<string, unknown>) => context.hooks!.executeHooks('PreToolUse', context, data);
  expect(await check({ ...write, toolId: 'file-read', parameters: { path: 'notes.txt' } })).toMatchObject({ allowed: false });
  expect(await check({ ...write, parameters: { path: 'notes.txt' } })).toMatchObject({ allowed: false });
  expect(requestApproval).not.toHaveBeenCalled();
  expect(await check(write)).toMatchObject({ allowed: false });
  expect(await check(write)).toMatchObject({ allowed: false });
  expect(await check(write)).toMatchObject({ allowed: true });
  expect(requestApproval).toHaveBeenCalledTimes(3);
  expect(requestApproval).toHaveBeenLastCalledWith(expect.objectContaining({
    toolName: write.toolId,
    effect: 'update',
    conversationId: write.conversationId,
    parameters: write.parameters,
  }));
  expect(requestApproval.mock.calls[2][0].parameters).not.toBe(write.parameters);
});

it('does not accept a late local approval after cancellation', async () => {
  const controller = new AbortController();
  const requestApproval = vi.fn<LocalToolApprovalBroker['requestApproval']>(async ({ signal }) => {
    expect(signal).toBe(controller.signal);
    controller.abort();
    return grant;
  });
  const { context } = await setup({ toolPolicy: { admission, approvalBroker: { requestApproval } } });
  await expect(context.hooks!.executeHooks('PreToolUse', { ...context, operationSignal: controller.signal }, write))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(requestApproval).toHaveBeenCalledOnce();
});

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
