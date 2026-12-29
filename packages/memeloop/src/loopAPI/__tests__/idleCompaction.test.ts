import { describe, expect, it, vi } from 'vitest';
import { createTestStorage } from '../../__tests__/testStorage.js';
import { workflowFixtures } from '../../__tests__/testWorkflows.js';
import { AgentProfileRegistry } from '../../agent/agentProfileRegistry.js';
import { BUILTIN_AGENT_TOOL_LOOP_DEFAULT_SCRIPT_ID } from '../../loops/agent-tool-loop/builtinLoopSources.js';
import type { WorkflowContext } from '../../types.js';
import { resolveIdleCompaction } from '../agent-tool-loop/idleCompaction.js';
import { mobileAgentLoopModuleImporter } from '../mobileAgentLoopModuleImporter.js';
import { LoopRegistryImpl } from '../registry.js';
import { ScriptLoadDeniedError } from '../scriptLoader.js';
import type { AgentDefinition, WorkflowReference } from '../types.js';

function context(): WorkflowContext {
  return {
    storage: createTestStorage(),
    tools: { getTool: () => undefined, listTools: () => [], registerTool: vi.fn() },
  };
}

function definition(workflow?: WorkflowReference): AgentDefinition {
  return {
    id: 'editing',
    name: 'Editing',
    description: '',
    ...(workflow && { workflow }),
    contributions: { settings: { threshold: 0.5, includeNotes: false, stale: 'unused' } },
  };
}

const builtin = { kind: 'builtin', id: BUILTIN_AGENT_TOOL_LOOP_DEFAULT_SCRIPT_ID } as const;
const source = `
  export const capabilities = { settings: {
    threshold: { type: 'number', label: 'Threshold', format: 'percent' },
    includeNotes: { type: 'boolean', label: 'Include notes' },
    length: { type: 'number', label: 'Length', default: 10 },
    short: { type: 'boolean', label: 'Short' }
  } };
  export function createCompactionPolicy(settings) {
    return { settings, frozen: Object.isFrozen(settings), manual: async () => 'custom', decide() {} };
  }
  export default function run() { throw new Error('unexpected turn'); }
`;

describe('resolveIdleCompaction', () => {
  it.each([
    { selection: 'implicit', profile: definition() },
    { selection: 'explicit', profile: definition(builtin) },
  ])('uses the $selection static default on mobile', async ({ profile }) => {
    const ctx = context();
    const importModule = vi.fn(mobileAgentLoopModuleImporter);
    ctx.loopScriptPolicy = { importModule };
    ctx.getWorkflowSettings = () => ({ threshold: 0.9 });
    const policy = await resolveIdleCompaction(ctx, profile, 'chat');
    expect(policy.manual).toBeTypeOf('function');
    const facts = { used: 50, budget: 100, hasTool: () => false, fits: () => true, prompt: () => '' };
    expect(await policy.decide(facts)).toMatchObject({ type: 'replace' });
    expect(importModule).not.toHaveBeenCalled();
  });

  it('applies the explicit builtin policy and the mobile importer restrictions', async () => {
    const ctx = context();
    ctx.loopScriptPolicy = { allowBuiltin: false, importModule: mobileAgentLoopModuleImporter };
    await expect(resolveIdleCompaction(ctx, definition(builtin), 'chat')).rejects.toThrow('disabled by policy');
    const profile = definition({ kind: 'specifier', specifier: 'custom' });
    await expect(resolveIdleCompaction(ctx, profile, 'chat')).rejects.toMatchObject({ code: 'AGENT_LOOP_MODULE_IMPORT_UNAVAILABLE' });
  });

  it.each(workflowFixtures)('uses one admitted $engine module and its own settings schema', async ({ workflow }) => {
    const ctx = context();
    const profile = definition(workflow(source));
    const admitScriptLoad = vi.fn(() => ({ allowed: true }));
    ctx.loopScriptPolicy = { allowSource: true, scriptLoadGate: { admitScriptLoad } };
    ctx.resolveAgentDefinition = vi.fn();
    ctx.getWorkflowSettings = vi.fn(async () => ({ threshold: 0.9, includeNotes: true, length: 'bad', short: true, stale: 'host' }));
    const policy = await resolveIdleCompaction(ctx, profile, 'chat');
    expect(admitScriptLoad).toHaveBeenCalledOnce();
    expect(ctx.resolveAgentDefinition).not.toHaveBeenCalled();
    expect(ctx.getWorkflowSettings).toHaveBeenCalledWith(profile);
    expect(policy).toMatchObject({ frozen: true, manual: expect.any(Function) });
    expect(policy).toHaveProperty('settings', { threshold: 0.5, includeNotes: false, length: 10, short: true });
  });

  it.each(workflowFixtures)('requires admission before inspecting $engine exports or preferences', async ({ workflow }) => {
    const ctx = context();
    const importModule = vi.fn();
    ctx.loopScriptPolicy = { allowSource: true, importModule };
    ctx.getWorkflowSettings = vi.fn();
    await expect(resolveIdleCompaction(ctx, definition(workflow(source)), 'chat')).rejects.toBeInstanceOf(ScriptLoadDeniedError);
    expect(importModule).not.toHaveBeenCalled();
    expect(ctx.getWorkflowSettings).not.toHaveBeenCalled();
  });

  it('keeps factories local to their module, even with a shared run export', async () => {
    const ctx = context();
    const run = vi.fn();
    const policy = { manual: vi.fn(), decide: vi.fn() };
    const createCompactionPolicy = vi.fn(() => policy);
    const importModule = vi.fn(async (id: string) =>
      id === 'opt-in'
        ? { run, createCompactionPolicy }
        : { run, createDefaultCompactionPolicy: createCompactionPolicy }
    );
    ctx.loopScriptPolicy = { importModule };
    const resolve = (specifier: string) => resolveIdleCompaction(ctx, definition({ kind: 'specifier', specifier }), 'chat');
    await expect(resolve('opt-in')).resolves.toBe(policy);
    await expect(resolve('plain')).rejects.toThrow('does not support an idle handoff');
    expect(importModule).toHaveBeenCalledTimes(2);
    expect(createCompactionPolicy).toHaveBeenCalledOnce();
    expect(createCompactionPolicy).toHaveBeenCalledWith({});
    expect(run).not.toHaveBeenCalled();
    expect(policy.manual).not.toHaveBeenCalled();
  });

  it('rejects malformed compaction exports without running the workflow', async () => {
    const ctx = context();
    const run = vi.fn();
    const profile = definition({ kind: 'specifier', specifier: 'invalid' });
    ctx.loopScriptPolicy = { importModule: async () => ({ run, createCompactionPolicy: true }) };
    await expect(resolveIdleCompaction(ctx, profile, 'chat')).rejects.toThrow('createCompactionPolicy export must be callable');
    ctx.loopScriptPolicy = { importModule: async () => ({ run, createCompactionPolicy: async () => ({ manual: true }) }) };
    await expect(resolveIdleCompaction(ctx, profile, 'chat')).rejects.toThrow('expected a manual function');
    expect(run).not.toHaveBeenCalled();
  });

  it('honors the registered profile and host before the role and loaded model definition', async () => {
    const ctx = context();
    const registry = new LoopRegistryImpl();
    ctx.loopRegistry = registry;
    const profile = definition({ kind: 'builtin', id: 'builtin:custom/editor' });
    const createRunner = vi.fn();
    const policy = { manual: vi.fn(), decide: vi.fn() };
    const resolveCompaction = vi.fn(async () => ({ capabilities: {}, createCompactionPolicy: () => policy }));
    registry.registerLoop({ id: 'custom', name: 'Custom', description: '', createRunner, resolveCompaction });
    const unregister = registry.registerProfile(profile);
    ctx.agentProfiles = new AgentProfileRegistry();
    ctx.agentProfiles.registerAgentProfile({
      ...definition({ kind: 'specifier', specifier: 'role' }),
      type: 'worker',
      permissions: { default: 'deny', rules: [] },
    });
    const importModule = vi.fn(async () => ({ default: vi.fn() }));
    ctx.loopScriptPolicy = { importModule };
    await expect(resolveIdleCompaction(ctx, definition(), 'chat')).resolves.toBe(policy);
    expect(resolveCompaction).toHaveBeenCalledWith({ profile, conversationId: 'chat', scriptPolicy: ctx.loopScriptPolicy });
    expect(createRunner).not.toHaveBeenCalled();
    expect(importModule).not.toHaveBeenCalled();
    unregister();
    await expect(resolveIdleCompaction(ctx, definition(), 'chat')).rejects.toThrow('does not support an idle handoff');
    expect(importModule).toHaveBeenCalledWith('role');
  });

  it('does not bypass a replacement host that lacks idle support', async () => {
    const ctx = context();
    ctx.loopRegistry = new LoopRegistryImpl();
    ctx.loopRegistry.registerLoop({ id: 'agent-tool-loop', name: 'Replacement', description: '', createRunner: vi.fn() });
    await expect(resolveIdleCompaction(ctx, definition(), 'chat')).rejects.toThrow('does not support an idle handoff');
  });
});
