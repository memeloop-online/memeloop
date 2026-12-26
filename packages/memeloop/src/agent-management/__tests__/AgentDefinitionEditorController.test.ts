import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentDefinition } from '../../agent/types.js';
import { AgentDefinitionEditorController } from '../AgentDefinitionEditorController.js';
import type { AgentDefinitionRepository, AgentInstanceClient, ScheduledTaskClient } from '../types.js';

afterEach(() => vi.useRealTimers());

function fixture(overrides: Partial<AgentDefinition> = {}) {
  const definition: AgentDefinition = {
    id: 'scripted',
    name: 'Scripted',
    description: 'Scripted',
    workflow: { kind: 'source', source: 'export default function run(ctx) { ctx.finish("ok"); }' },
    contributions: { prompts: [], settings: { verbose: false, count: 0 }, promptTrees: { rules: [], extra: [{ id: 'group', children: [{ id: 'nested' }] }] } },
    toolPolicy: { allowedTools: [], disabledTools: ['shell'], options: { search: { limit: 4 } } },
    permissions: { default: 'deny' },
    workflowInputs: { topic: '' },
    metadata: { workers: ['worker'] },
    ...overrides,
  };
  const updateAgentDef = vi.fn<AgentDefinitionRepository['updateAgentDef']>(async change => ({ ...definition, ...change }));
  const getWorkflowSchema = vi.fn<AgentInstanceClient['getWorkflowSchema']>(async () => ({ title: 'Script' }));
  const repository: AgentDefinitionRepository = {
    createAgentDef: vi.fn(async (value: AgentDefinition) => value),
    updateAgentDef,
    getAgentDefs: vi.fn(async () => [definition]),
    getAgentDef: vi.fn(async () => definition),
    getAgentTemplates: vi.fn(async () => []),
    deleteAgentDef: vi.fn(async () => {}),
  };
  const instanceClient: AgentInstanceClient = {
    createAgent: vi.fn(async () => ({ id: 'preview' })),
    fetchAgent: vi.fn(),
    updateAgent: vi.fn(),
    cancelAgent: vi.fn(),
    deleteAgent: vi.fn(),
    subscribeToUpdates: vi.fn(),
    getWorkflowSchema,
  };
  const scheduledTaskClient: ScheduledTaskClient = {
    listScheduledTasksForAgent: vi.fn(),
    createScheduledTask: vi.fn(),
    updateScheduledTask: vi.fn(),
    deleteScheduledTask: vi.fn(),
    getCronPreviewDates: vi.fn(),
  };
  const editor = new AgentDefinitionEditorController({
    definitionRepository: repository,
    agentInstanceClient: instanceClient,
    scheduledTaskClient,
    onError: vi.fn(),
  });
  return { definition, editor, getWorkflowSchema, updateAgentDef };
}

describe('AgentDefinitionEditorController workflow configuration', () => {
  it('resolves the reference and preserves all portable and host fields in both save paths', async () => {
    vi.useFakeTimers();
    const { definition, editor, getWorkflowSchema, updateAgentDef } = fixture();
    await editor.loadDefinition(definition.id);
    expect(getWorkflowSchema).toHaveBeenCalledWith(definition.workflow);
    expect(editor.getState().promptSchema).toEqual({ title: 'Script' });
    await editor.saveNow();
    expect(updateAgentDef).toHaveBeenLastCalledWith(definition);
    editor.updateDefinition({ id: definition.id, name: 'Updated' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updateAgentDef).toHaveBeenLastCalledWith({ ...definition, name: 'Updated' });
  });

  it('does not invent a workflow or contributions for an injected script', async () => {
    const { definition, editor, getWorkflowSchema, updateAgentDef } = fixture({ workflow: undefined, contributions: undefined });
    await editor.loadDefinition(definition.id);
    expect(getWorkflowSchema).not.toHaveBeenCalled();
    expect(editor.getState().promptSchema).toBeNull();
    await editor.saveNow();
    expect(updateAgentDef.mock.calls[0][0]).toStrictEqual(definition);
  });

  it('ignores late schema responses after a workflow changes or is cleared', async () => {
    vi.useFakeTimers();
    const { definition, editor, getWorkflowSchema } = fixture({ promptSchema: { title: 'Host' } });
    await editor.loadDefinition(definition.id);
    expect(getWorkflowSchema).not.toHaveBeenCalled();
    expect(editor.getState().promptSchema).toEqual({ title: 'Host' });
    let resolve!: (schema: Record<string, unknown>) => void;
    getWorkflowSchema.mockReturnValueOnce(
      new Promise(done => {
        resolve = done;
      }),
    );
    const pending = editor.reloadSchema({ kind: 'specifier', specifier: './other.mjs' });
    await editor.reloadSchema({ kind: 'builtin', id: 'builtin' });
    resolve({ title: 'Stale' });
    await pending;
    expect(editor.getState().promptSchema).toEqual({ title: 'Script' });
    editor.updateDefinition({ id: definition.id, workflow: undefined });
    expect(editor.getState().promptSchema).toBeNull();
    expect(getWorkflowSchema).toHaveBeenCalledTimes(2);
  });
});
