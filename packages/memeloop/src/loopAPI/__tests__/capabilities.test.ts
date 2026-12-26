import { describe, expect, it, vi } from 'vitest';
import { inlineWorkflow, workflowFixtures } from '../../__tests__/testWorkflows.js';

import { createTestStorage } from '../../__tests__/testStorage.js';
import type { AgentDefinition } from '../../agent/types.js';
import { getBuiltinAgentAgentLoopSource } from '../../loops/agent-agent-loop/builtinLoopSources.js';
import { resolveAgentLoopCapabilities } from '../../runtime.js';
import type { WorkflowContext } from '../../types.js';
import { createDefaultCompactionPolicy, defaultWorkflowCapabilities } from '../agent-tool-loop/defaultWorkflow.js';
import { createAgentToolLoopDefinition } from '../agent-tool-loop/loop.js';
import { getLoadedScriptCapabilities, getLoadedScriptMetadata, loadAgentLoopScript } from '../scriptLoader.js';
import { resolveWorkflowSettings, workflowRunSettings } from '../workflowCapabilities.js';

const policy = { allowSource: true, scriptLoadGate: { admitScriptLoad: async () => ({ allowed: true }) } };
function context(): WorkflowContext {
  return {
    storage: createTestStorage(),
    llmProvider: {
      name: 'test',
      chat: async function*() {
        yield { type: 'finish', finishReason: 'stop' };
      },
    },
    tools: { getTool: () => undefined, listTools: () => [], registerTool: vi.fn() },
    network: { start: vi.fn(), stop: vi.fn() },
    syncAdapters: [],
    loopScriptPolicy: policy,
  };
}
function definition(source: string, workflow = inlineWorkflow): AgentDefinition {
  return {
    id: 'custom',
    name: 'Custom',
    description: 'A workflow',
    contributions: { prompts: [] },
    toolPolicy: { allowedTools: [] },
    version: '1',
    workflow: workflow(source),
  };
}

describe('selected MJS workflow capabilities', () => {
  it('prefers valid Persona contributions, ignores stale fields and preserves settings admitted before an edit', async () => {
    const profile = {
      ...definition('export default () => "ok"'),
      contributions: { settings: { threshold: 3, defaultSendMode: 'queue', noteHandoff: false, undeclared: true } },
    };
    const prefs = vi.fn(() => ({ threshold: 0.68, noteHandoff: true, defaultSendMode: 'interrupt' }));
    const settings = await workflowRunSettings(defaultWorkflowCapabilities, profile, prefs);
    expect(settings).toEqual({ threshold: 0.68, noteHandoff: false, defaultSendMode: 'queue', manualModel: 'free' });
    profile.contributions.settings.defaultSendMode = 'supplement';
    expect(await workflowRunSettings(defaultWorkflowCapabilities, profile, prefs, settings)).toEqual(settings);
    expect(Object.isFrozen(settings)).toBe(true);
    expect(prefs).toHaveBeenCalledOnce();
  });

  it('reads the default assistant capability from its admitted builtin script', async () => {
    const capabilities = await resolveAgentLoopCapabilities(context(), { definitionId: 'memeloop:general-assistant' });
    expect(capabilities).toEqual(defaultWorkflowCapabilities);
    expect(capabilities).toMatchObject({
      inbox: true,
      goal: true,
      composerActions: [{ id: 'goal', kind: 'text', label: 'Goal', handler: 'goal', translations: { 'zh-Hans': { description: expect.stringContaining('暂停') } } }],
      sendModes: [
        { id: 'supplement', delivery: 'supplement' },
        { id: 'queue', delivery: 'queue' },
        { id: 'interrupt', delivery: 'interrupt' },
        { id: 'compactFirst', delivery: 'queue', beforeSend: 'compact', whenIdle: 'distinct' },
      ],
    });
    expect(resolveWorkflowSettings(capabilities, { stale: 'field', defaultSendMode: 'deleted', threshold: 2, manualModel: 'missing', noteHandoff: 'true' })).toEqual({
      defaultSendMode: 'supplement',
      threshold: 0.85,
      manualModel: 'free',
      noteHandoff: false,
    });
  });

  it.each(workflowFixtures)('follows live source changes for $engine and preserves ordinary execution', async ({ workflow }) => {
    const ctx = context();
    let selected = definition('export const capabilities = { goal: true }; export default () => "ordinary";', workflow);
    const resolve = vi.fn(async () => selected);
    ctx.resolveAgentDefinition = resolve;
    const options = { definitionId: 'custom', conversationId: 'chat' };
    await expect(resolveAgentLoopCapabilities(ctx, options)).resolves.toEqual({ goal: true });
    expect(resolve).toHaveBeenCalledWith('custom', { conversationId: 'chat' });
    selected = definition('export default () => "ordinary";', workflow);
    await expect(resolveAgentLoopCapabilities(ctx, options)).resolves.toEqual({});
    const script = await loadAgentLoopScript<() => string>(selected.workflow!, { ...policy, getBuiltinScriptSource: getBuiltinAgentAgentLoopSource });
    expect(script()).toBe('ordinary');
    selected = definition('export const capabilities = { goal: false }; export default () => "ordinary";', workflow);
    await expect(resolveAgentLoopCapabilities(ctx, options)).resolves.toEqual({ goal: false });
  });

  it('selects manual, hot and opted-in knowledge handoffs from the default MJS policy', () => {
    const facts = { used: 85, budget: 100, manual: false, knowledgeAvailable: true };
    const defaults = createDefaultCompactionPolicy();
    expect(defaults.decide({ ...facts, used: 84 })).toBeUndefined();
    expect(defaults.decide({ ...facts, budget: undefined })).toBeUndefined();
    expect(defaults.decide(facts)).toBe('hot');
    expect(defaults.decide({ ...facts, manual: true })).toBe('free');
    const custom = createDefaultCompactionPolicy({ threshold: 0.5, noteHandoff: true, manualModel: 'current' });
    expect(custom.target).toBeLessThan(0.5);
    expect(custom.decide({ ...facts, used: 50 })).toBe('knowledge');
    expect(custom.decide({ ...facts, knowledgeAvailable: false })).toBe('hot');
    expect(custom.decide({ ...facts, manual: true })).toBe('current');
    expect(custom.instruction({ mode: 'knowledge', keepIndex: 2, toolCallId: 'batch-1' })).toContain('batch-1');
    expect(custom.recovery('wiki/name/rev')).toContain('wiki/name/rev');
  });

  it('uses the statically bundled MJS capabilities when no script is selected', async () => {
    const ctx = context();
    ctx.resolveAgentDefinition = async () => ({
      id: 'custom',
      name: 'Plain',
      description: 'Plain',
      contributions: { prompts: [] },
      toolPolicy: { allowedTools: [] },
      version: '1',
    });
    await expect(resolveAgentLoopCapabilities(ctx, { definitionId: 'custom' })).resolves.toMatchObject({ inbox: true, goal: true, toolDisclosure: 'script' });
  });

  it('uses the same specifier declarations at lookup and execution without creating checkpoint metadata', async () => {
    const ctx = context();
    const profile = { id: 'custom', name: 'Custom', description: 'A workflow', workflow: { kind: 'specifier' as const, specifier: 'my-workflow' } };
    const capabilities = {
      sendModes: [{ id: 'later', label: 'Later', delivery: 'queue' }],
      settings: { topic: { type: 'select', label: 'Topic', options: [{ id: 'work', label: 'Work' }], default: 'work' } },
    };
    const run = vi.fn(() => 'ok');
    const importModule = async () => ({ default: run, capabilities });
    ctx.loopScriptPolicy = { importModule };
    ctx.getWorkflowSettings = () => ({ topic: 'unknown' });
    const selected = await resolveAgentLoopCapabilities(ctx, { definitionId: profile.id }, profile);
    expect(selected).toEqual(capabilities);
    expect(run).not.toHaveBeenCalled();
    expect(getLoadedScriptMetadata(run)).toBeUndefined();
    const runner = createAgentToolLoopDefinition().createRunner({ ...ctx, profile, scriptPolicy: ctx.loopScriptPolicy });
    for await (const step of runner({ conversationId: 'chat', message: 'hello' })) expect(step.data).toBe('ok');
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ workflowCapabilities: selected }),
      input: expect.objectContaining({ workflowSettings: { topic: 'work', defaultSendMode: 'later' } }),
    }));
    capabilities.sendModes[0].label = 'Changed';
    capabilities.settings.topic.options[0].label = 'Changed';
    expect(selected.sendModes?.[0].label).toBe('Later');
    expect(selected.settings?.topic.options?.[0].label).toBe('Work');
    expect(Object.isFrozen(selected.settings?.topic.options?.[0])).toBe(true);
  });

  it.each(workflowFixtures)('checks admission before importing a $engine capability declaration', async ({ workflow }) => {
    const ctx = context();
    ctx.resolveAgentDefinition = async () => definition('export const capabilities = { goal: true }; export default () => "denied";', workflow);
    const importModule = vi.fn();
    ctx.loopScriptPolicy = { allowSource: true, importModule };
    await expect(resolveAgentLoopCapabilities(ctx, { definitionId: 'custom' })).rejects.toThrow('denied');
    expect(importModule).not.toHaveBeenCalled();
  });

  it('does not transfer declarations between modules sharing a default export', async () => {
    const run = () => 'shared';
    const importModule = async (id: string) => id === 'goals' ? { default: run, capabilities: { goal: true } } : { default: run };
    const goals = await loadAgentLoopScript({ kind: 'specifier', specifier: 'goals' }, { importModule });
    const plain = await loadAgentLoopScript({ kind: 'specifier', specifier: 'plain' }, { importModule });
    expect(getLoadedScriptCapabilities(plain)).toBeUndefined();
    expect(getLoadedScriptCapabilities(goals)).toEqual({ goal: true });
  });

  it('does not execute the workflow to inspect its capabilities and detaches the declaration', async () => {
    const run = vi.fn();
    const action = { id: 'brief', kind: 'text', label: 'Brief', translations: { fr: { description: 'Consigne' } } };
    const capabilities = { goal: true, composerActions: [action] };
    const script = await loadAgentLoopScript({ kind: 'source', source: 'export default () => 123;' }, {
      ...policy,
      importModule: async () => ({ default: run, capabilities }),
    });
    capabilities.goal = false;
    action.label = 'Changed';
    action.translations.fr.description = 'Changed';
    expect(getLoadedScriptMetadata(script)?.capabilities).toEqual({
      goal: true,
      composerActions: [{ id: 'brief', kind: 'text', label: 'Brief', translations: { fr: { description: 'Consigne' } } }],
    });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    '{ goal: "yes" }',
    '[]',
    '{ other: true }',
    '{ sendModes: [{ id: "a", label: "A" }, { id: "a", label: "B" }] }',
    '{ sendModes: [{ id: "a", label: "A", delivery: "unknown" }] }',
    '{ settings: { enabled: { type: "boolean", label: "Enabled", default: "false" } } }',
    '{ settings: { pick: { type: "select", label: "Pick", default: "x", options: [{ id: "y", label: "Y" }] } } }',
    '{ defaultTools: ["tool", "tool"] }',
    '{ goal: true, goalPolicy: { retryDelayMs: 0 } }',
    '{ goalPolicy: { continuationDelayMs: 100 } }',
  ])('rejects malformed capability export %s', async capabilities => {
    await expect(loadAgentLoopScript({ kind: 'source', source: 'export const capabilities = ' + capabilities + '; export default () => 1;' }, policy))
      .rejects.toThrow('Invalid agent workflow capabilities');
  });
});
