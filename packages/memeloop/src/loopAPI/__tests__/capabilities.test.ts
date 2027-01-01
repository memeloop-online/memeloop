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
  it('never accepts a memory workspace or local opt-in from an imported Persona', async () => {
    const profile = {
      ...definition('export default () => "ok"'),
      contributions: { settings: { noteHandoff: true, knowledgeWorkspaceId: 'foreign' } },
    };
    const denied = await workflowRunSettings(defaultWorkflowCapabilities, profile);
    expect(denied.noteHandoff).toBe(false);
    expect(denied.knowledgeWorkspaceId).toBeUndefined();
    const allowed = await workflowRunSettings(defaultWorkflowCapabilities, profile, () => ({ noteHandoff: true, knowledgeWorkspaceId: 'local' }));
    expect(allowed.knowledgeWorkspaceId).toBe('local');
  });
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

  it('allows an early tool iteration only with a specific, available Wiki and room for the reminder', async () => {
    const facts = { used: 85, budget: 100, hasTool: () => true, fits: () => true, prompt: () => '' };
    const defaults = createDefaultCompactionPolicy();
    expect(await defaults.decide({ ...facts, used: 84 })).toBeUndefined();
    expect(await defaults.decide({ ...facts, budget: undefined })).toBeUndefined();
    expect(await defaults.decide(facts)).toMatchObject({ type: 'replace', target: 0.6 });
    const custom = createDefaultCompactionPolicy({ threshold: 0.5, noteHandoff: true, knowledgeWorkspaceId: 'project' });
    const unavailable = createDefaultCompactionPolicy({ threshold: 0.5, noteHandoff: true, knowledgeWorkspaceId: 'project' });
    expect(await unavailable.decide({ ...facts, used: 45, hasTool: name => name !== 'tiddler-read' })).toBeUndefined();
    expect(await unavailable.decide({ ...facts, used: 50, fits: () => false })).toMatchObject({ type: 'replace', target: 0.35 });
    expect(await custom.decide({ ...facts, used: 45 })).toMatchObject({ type: 'append', text: expect.stringContaining('project') });
    expect(await custom.decide({ ...facts, used: 45 })).toBeUndefined();
    expect(await custom.decide({ ...facts, used: 50 })).toMatchObject({ type: 'replace', target: 0.35 });
  });

  it.each(['explicit', 'mixed', 'readonly', 'open', 'unknown'])('falls back to summary for %s Wiki binding', async mode => {
    const policy = createDefaultCompactionPolicy({ noteHandoff: true, ...(mode === 'explicit' ? { knowledgeWorkspaceId: 'chosen' } : {}) });
    expect(
      await policy.decide({
        used: 85,
        budget: 100,
        fits: () => true,
        prompt: () => '',
        hasTool: name => mode !== 'readonly' || name !== 'tiddler-put',
        toolInputSchema: name =>
          mode === 'unknown' ? undefined : {
            type: 'object',
            additionalProperties: mode === 'open',
            properties: mode === 'mixed' && name === 'tiddler-search' ? { workspaceId: {} } : {},
          },
      }),
    ).toMatchObject({ type: 'replace', target: 0.6 });
  });

  describe('Wiki handoff grace', () => {
    const facts = { used: 86, budget: 100, hasTool: () => true, fits: () => true, prompt: () => '' };

    it('can use the current conversation Wiki and retains the exact resolved ID for recovery', async () => {
      const policy = createDefaultCompactionPolicy({ noteHandoff: true });
      const state = { ...facts, toolInputSchema: () => ({ type: 'object', properties: { workspaceId: {} }, additionalProperties: false }) };
      expect(await policy.decide(state)).toMatchObject({ type: 'append' });
      policy.onToolResult!({
        type: 'tool-result',
        toolName: 'tiddler-read',
        parentCallId: 'script',
        parameters: { title: 'Index' },
        result: JSON.stringify({ workspaceId: 'project', tiddler: { title: 'Index', text: '[[Next]]' } }),
      });
      policy.onToolResult!({ type: 'tool-result', toolName: 'run-tool-script', toolCallId: 'script', result: '{"resumeFrom":"Index"}' });
      const decision = await policy.decide(state);
      expect(decision).toMatchObject({ type: 'replace', target: 0 });
      if (decision?.type === 'replace') expect(await decision.render({} as never)).toContain('"workspaceId":"project"');
    });

    async function start() {
      const policy = createDefaultCompactionPolicy({ noteHandoff: true, knowledgeWorkspaceId: 'project' });
      expect(await policy.decide(facts)).toMatchObject({ type: 'append' });
      let batch = 0;
      return (toolName: string, payload: object, claim = {}) => {
        const toolCallId = String(++batch);
        policy.onToolResult!({
          type: 'tool-result',
          toolName,
          parentCallId: toolCallId,
          result: JSON.stringify({ workspaceId: 'project', ...payload }),
        });
        policy.onToolResult!({ type: 'tool-result', toolName: 'run-tool-script', toolCallId, result: JSON.stringify(claim) });
        return policy.decide(facts);
      };
    }

    it('allows separate search and write batches before a verified read', async () => {
      const step = await start();
      expect(await step('tiddler-search', { tiddlers: [] })).toMatchObject({ type: 'append' });
      expect(await step('tiddler-put', { ok: true, title: 'Entry' })).toMatchObject({ type: 'append' });
      expect(await step('tiddler-read', { tiddler: { title: 'Entry', text: '[[Work]]' } }, { resumeFrom: 'Entry' }))
        .toMatchObject({ type: 'replace', target: 0, render: expect.any(Function) });
    });

    it('does not grant grace for another Wiki', async () => {
      const step = await start();
      expect(await step('tiddler-search', { workspaceId: 'other', tiddlers: [] })).toMatchObject({ type: 'replace', target: 0.6 });
    });

    it('does not renew grace for repeated searches', async () => {
      const step = await start();
      expect(await step('tiddler-search', { tiddlers: [] })).toMatchObject({ type: 'append' });
      expect(await step('tiddler-search', { tiddlers: [] })).toMatchObject({ type: 'replace', target: 0.6 });
    });

    it('caps grace at four batches even for distinct writes', async () => {
      const step = await start();
      for (let i = 0; i < 4; i++) {
        expect(await step('tiddler-put', { ok: true, title: String(i) })).toMatchObject({ type: 'append' });
      }
      expect(await step('tiddler-put', { ok: true, title: 'Extra' })).toMatchObject({ type: 'replace', target: 0.6 });
    });
  });

  it.each(['wrong Wiki', 'mismatched title', 'other script', 'missing', 'failed', 'claim alone'])('rejects unverified reset: %s', async reason => {
    const policy = createDefaultCompactionPolicy({ noteHandoff: true, knowledgeWorkspaceId: 'project' });
    const facts = { used: 85, budget: 100, hasTool: () => true, fits: () => true, prompt: () => '' };
    expect(await policy.decide(facts)).toMatchObject({ type: 'append' });
    if (reason !== 'claim alone') {
      policy.onToolResult!({
        type: 'tool-result',
        toolName: 'tiddler-read',
        parentCallId: reason === 'other script' ? 'x' : 'a',
        isError: reason === 'failed',
        result: JSON.stringify({
          workspaceId: reason === 'wrong Wiki' ? 'other' : 'project',
          tiddler: reason === 'missing' ? undefined : { title: 'Entry', text: '[[Work]]' },
        }),
      });
    }
    policy.onToolResult!({
      type: 'tool-result',
      toolName: 'run-tool-script',
      toolCallId: 'a',
      result: JSON.stringify({ resumeFrom: reason === 'mismatched title' ? 'Other' : 'Entry' }),
    });
    expect(await policy.decide(facts)).toMatchObject({ type: 'replace', target: 0.6 });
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
