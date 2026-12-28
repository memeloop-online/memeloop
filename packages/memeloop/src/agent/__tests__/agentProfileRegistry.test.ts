import { beforeEach, describe, expect, it } from 'vitest';

import { AgentProfileRegistry } from '../agentProfileRegistry.js';
import type { AgentProfile } from '../agentProfiles.js';
import { agentDefinitionForRole, buildAgent, BUILTIN_AGENT_PROFILES, exploreAgent, librarianAgent, oracleAgent, planAgent } from '../agentProfiles.js';

function makeTestDef(overrides?: Partial<AgentProfile>): AgentProfile {
  return {
    id: 'test:custom',
    name: 'Custom Test Agent',
    type: 'build',
    description: 'Test agent',
    contributions: { prompts: [{ id: 'system', role: 'system', text: 'You are a test agent.' }] },
    toolPolicy: { allowedTools: [] },
    version: '1.0.0',
    permissions: { default: 'allow', rules: [] },
    ...overrides,
  };
}

describe('AgentProfileRegistry', () => {
  let registry: AgentProfileRegistry;

  beforeEach(() => {
    registry = new AgentProfileRegistry();
  });

  it('is pre-seeded with built-in agent profiles', () => {
    const profiles = registry.listAgentProfiles();
    expect(profiles.length).toBe(5);
    expect(profiles.map((profile) => profile.id)).toEqual([
      'memeloop:build',
      'memeloop:plan',
      'memeloop:explore',
      'memeloop:oracle',
      'memeloop:librarian',
    ]);
  });

  it('can register a new agent profile', () => {
    const def = makeTestDef();
    registry.registerAgentProfile(def);
    expect(registry.listAgentProfiles().length).toBe(6);
    expect(registry.getAgentProfile('test:custom')).toEqual(def);
  });

  it('strips only registry search fields and keeps the exact permission and execution bindings', () => {
    const def = makeTestDef({
      type: 'review',
      role: { id: 'review', displayName: 'Reviewer', description: '', category: 'audit' },
      permissions: { default: 'deny', rules: [{ pattern: 'read', action: 'ask' }] },
      workflow: { kind: 'builtin', id: 'builtin:review/check' },
      contributions: { prompts: [], settings: { notes: false, limit: 0 } },
      toolPolicy: {
        allowedTools: ['read', 'wikiSearch'],
        disabledTools: ['wikiSearch'],
        options: { read: { approval: { mode: 'confirm', denyPatterns: ['private/*'] }, response: 'handler option' } },
      },
      workflowInputs: { brief: 'Read only', suffix: '' },
      modelConfig: { ownerPeerId: 'desktop', providerId: 'local', modelId: 'review', parameters: { temperature: 0 } },
      heartbeat: { enabled: false, intervalSeconds: 60, message: 'Review pending changes' },
      avatarUrl: 'https://example.org/reviewer.png',
      promptSchema: { type: 'object' },
    });
    delete def.version;
    registry.registerAgentProfile(def);
    const stored = registry.getAgentProfile(def.id)!;
    expect(stored).toStrictEqual(def);
    const definition = agentDefinitionForRole(stored);
    expect(definition).not.toHaveProperty('type');
    expect(definition).not.toHaveProperty('role');
    expect({ ...definition, type: def.type, role: def.role }).toStrictEqual(def);
    expect(definition.permissions).toBe(stored.permissions);
    expect(definition.modelConfig).toBe(stored.modelConfig);
    expect(definition.contributions).toBe(stored.contributions);
    expect(stored).toStrictEqual(def);
  });

  it.each(
    [
      ['unknown contribution', { contributions: { prompts: [], response: [] } }, /Invalid Persona contributions/],
      ['host setting in contributions', { contributions: { toolPolicy: {} } }, /Invalid Persona contributions/],
      ['invalid workflow', { workflow: { kind: 'builtin', id: '' } }, /Invalid workflow reference/],
      ['non-string input', { workflowInputs: { brief: false } }, /Workflow inputs must be strings/],
      ['empty exclusion', { toolPolicy: { disabledTools: [''] } }, /Invalid tool selection/],
      ['wrapped options', { toolPolicy: { options: { read: { enabled: true } } } }, /Invalid tool options/],
      ['duplicate node ID', { contributions: { prompts: [{ id: 'root', children: [{ id: 'root' }] }] } }, /distinct IDs/],
      ['malformed prompt slot', { contributions: { promptTrees: { review: [{ id: 'root', children: null }] } } }, /prompt tree/],
      ['null prompts', { contributions: { prompts: null } }, /prompt tree/],
      ['nested definition', { protocolDef: {} }, /unknown fields/],
      ['extra prompt string', { prompt: 'duplicate' }, /unknown fields/],
      ['host metadata', { metadata: {} }, /unknown fields/],
      ['host schema', { schema: {} }, /unknown fields/],
      ['host extensions', { extensions: [] }, /unknown fields/],
      ['invalid model parameter', { modelConfig: { providerId: 'local', modelId: 'model', parameters: { temperature: -1 } } }, /temperature/],
      ['invalid heartbeat', { heartbeat: { enabled: true, intervalSeconds: 0, message: 'tick' } }, /intervalSeconds/],
      ['unknown role field', { role: { id: 'role', displayName: 'Reader', permissions: {} } }, /unknown fields/],
      ['missing permission default', { permissions: { rules: [] } }, /permission default/],
      ['missing permission rules', { permissions: { default: 'deny' } }, /permission rules/],
      ['nested permission override', { permissions: { default: 'deny', rules: [], perAgent: {} } }, /unknown fields/],
      ['extra rule field', { permissions: { default: 'deny', rules: [{ pattern: '*', action: 'allow', extra: true }] } }, /unknown fields/],
      ['empty rule pattern', { permissions: { default: 'deny', rules: [{ pattern: '', action: 'allow' }] } }, /rule pattern/],
    ] as const,
  )('rejects %s before registering the profile', (_, fields, error) => {
    const def = makeTestDef();
    Object.assign(def, fields);
    expect(() => registry.registerAgentProfile(def)).toThrow(error);
    expect(registry.getAgentProfile(def.id)).toBeUndefined();
  });

  it('rejects accidental override of an existing agent profile', () => {
    const updated: AgentProfile = {
      ...buildAgent,
      contributions: { prompts: [{ id: 'system', role: 'system', text: 'Updated build agent prompt.' }] },
    };
    expect(() => registry.registerAgentProfile(updated)).toThrow('already registered');
    expect(registry.getAgentProfile('memeloop:build')).toStrictEqual(buildAgent);
  });

  it('throws when registering an agent with empty id', () => {
    expect(() => {
      registry.registerAgentProfile(makeTestDef({ id: '' }));
    }).toThrow(/non-empty id/);
  });

  it('throws when registering an agent without a name', () => {
    expect(() => {
      registry.registerAgentProfile(makeTestDef({ name: '' }));
    }).toThrow(/must have a name/);
  });

  it('throws when registering an agent without a type', () => {
    expect(() => {
      registry.registerAgentProfile(makeTestDef({ type: '' as never }));
    }).toThrow(/must have a type/);
  });

  it.each(['description', 'permissions'] as const)('requires %s even when no prompt is supplied', field => {
    const def = makeTestDef();
    delete def.contributions;
    Reflect.deleteProperty(def, field);
    expect(() => registry.registerAgentProfile(def)).toThrow(new RegExp(field));
  });

  it.each([
    { label: 'absent contributions', fields: {} },
    { label: 'omitted prompts', fields: { contributions: { settings: { enabled: false } } } },
    { label: 'empty prompt tree', fields: { contributions: { prompts: [] } } },
    { label: 'empty text', fields: { contributions: { prompts: [{ id: 'blank', text: '' }] } } },
  ])('preserves $label without injecting a default prompt', ({ fields }) => {
    const profile = makeTestDef({ description: '' });
    delete profile.contributions;
    Object.assign(profile, fields);
    registry.registerAgentProfile(profile);
    expect(registry.getAgentProfile(profile.id)).toStrictEqual(profile);
  });

  it('getAgentProfile returns undefined for non-existent profile', () => {
    expect(registry.getAgentProfile('nonexistent')).toBeUndefined();
  });

  it('listAgentProfilesByType filters profiles by type', () => {
    const oracleAgents = registry.listAgentProfilesByType('oracle');
    expect(oracleAgents.length).toBe(1);
    expect(oracleAgents[0]?.id).toBe('memeloop:oracle');
  });

  it('does not allow raw removal of builtin profiles', () => {
    expect(registry.unregisterAgentProfile('memeloop:build')).toBe(false);
    expect(registry.getAgentProfile('memeloop:build')).toEqual(buildAgent);
    expect(registry.listAgentProfiles().length).toBe(5);
  });

  it('unregisterAgentProfile returns false for unknown profile', () => {
    expect(registry.unregisterAgentProfile('nonexistent')).toBe(false);
  });

  it('reset clears all custom agents and restores defaults', () => {
    const def = makeTestDef();
    registry.registerAgentProfile(def);
    expect(registry.listAgentProfiles().length).toBe(6);
    registry.reset();
    expect(registry.listAgentProfiles().length).toBe(5);
    expect(registry.getAgentProfile('test:custom')).toBeUndefined();
  });

  it('owned cleanup is isolated and stale cleanup cannot delete a trusted replacement', () => {
    const first = makeTestDef();
    const disposeFirst = registry.registerAgentProfile(first);
    const replacement = { ...first, name: 'Trusted replacement' };
    const disposeReplacement = registry.replaceAgentProfile(replacement);
    disposeFirst();
    expect(registry.getAgentProfile(first.id)).toEqual(replacement);
    disposeReplacement();
    expect(registry.getAgentProfile(first.id)).toBeUndefined();
  });
  it('does not expose mutable internal profile state', () => {
    const profile = registry.getAgentProfile('memeloop:build');
    expect(profile).toBeDefined();
    profile!.permissions.default = 'deny';
    profile!.contributions!.prompts![0].text = 'hostile prompt';

    expect(registry.getAgentProfile('memeloop:build')?.permissions.default).toBe('allow');
    expect(registry.getAgentProfile('memeloop:build')?.contributions).toStrictEqual(buildAgent.contributions);
    const custom = makeTestDef();
    registry.registerAgentProfile(custom);
    registry.getAgentProfile(custom.id)!.toolPolicy!.allowedTools!.push('hostile.tool');
    expect(registry.getAgentProfile(custom.id)?.toolPolicy?.allowedTools).toEqual([]);
    const listed = registry.listAgentProfilesByType('plan')[0];
    listed.permissions.rules[0].action = 'deny';
    expect(registry.getAgentProfile(planAgent.id)?.permissions).toStrictEqual(planAgent.permissions);
  });

  it.each([
    ['Map', () => makeTestDef({ permissions: new Map() as never })],
    ['Date in options', () => makeTestDef({ toolPolicy: { options: { read: { date: new Date() } } } })],
    ['invalid type', () => makeTestDef({ type: 42 as never })],
    ['invalid rule', () =>
      makeTestDef({
        permissions: { default: 'allow', rules: [{ pattern: 'x', action: 'maybe' as never }] },
      })],
  ])('rejects hostile non-schema input: %s', (_name, makeProfile) => {
    expect(() => registry.registerAgentProfile(makeProfile())).toThrow();
  });

  it('rejects cyclic, accessor, and over-budget profiles without invoking getters', () => {
    const cyclic = makeTestDef() as AgentProfile & { self?: unknown };
    cyclic.self = cyclic;
    expect(() => registry.registerAgentProfile(cyclic)).toThrow();

    let getterCalls = 0;
    const accessor = makeTestDef();
    Object.defineProperty(accessor, 'name', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 'hostile';
      },
    });
    expect(() => registry.registerAgentProfile(accessor)).toThrow();
    expect(getterCalls).toBe(0);

    expect(() =>
      registry.registerAgentProfile(makeTestDef({
        contributions: { prompts: [{ id: 'system', role: 'system', text: 'x'.repeat(300_000) }] },
      }))
    ).toThrow();
  });

  it('detaches registered input from later mutation', () => {
    const profile = makeTestDef({ modelConfig: { providerId: 'host', modelId: 'local', parameters: { temperature: 0 } } });
    const original = structuredClone(profile);
    registry.registerAgentProfile(profile);
    profile.name = 'mutated';
    profile.permissions.default = 'deny';
    profile.contributions!.prompts![0].text = 'mutated';
    profile.modelConfig!.parameters!.temperature = 1;
    expect(registry.getAgentProfile('test:custom')).toStrictEqual(original);
  });
});

describe('pre-defined agents', () => {
  it('buildAgent has full access permissions', () => {
    expect(buildAgent.permissions.default).toBe('allow');
    expect(buildAgent.permissions.rules).toHaveLength(0);
    expect(buildAgent.type).toBe('build');
  });

  it('planAgent is read-only', () => {
    expect(planAgent.permissions.default).toBe('deny');
    expect(planAgent.permissions.rules.length).toBeGreaterThan(0);
    // All allowed tools are read/search
    for (const rule of planAgent.permissions.rules) {
      expect(['file-read', 'file-search', 'file-list', 'file-find']).toContain(
        rule.pattern,
      );
      expect(rule.action).toBe('allow');
    }
    expect(planAgent.type).toBe('plan');
  });

  it('exploreAgent has read + search + LSP permissions', () => {
    expect(exploreAgent.permissions.default).toBe('deny');
    const patterns = exploreAgent.permissions.rules.map((r) => r.pattern);
    expect(patterns).toContain('code-lookup');
    expect(patterns).toContain('file-read');
    expect(exploreAgent.type).toBe('explore');
  });

  it('oracleAgent is read-only for architecture consultation', () => {
    expect(oracleAgent.permissions.default).toBe('deny');
    const patterns = oracleAgent.permissions.rules.map((r) => r.pattern);
    expect(patterns).toContain('code-lookup');
    expect(patterns).not.toContain('terminal.*');
    expect(oracleAgent.type).toBe('oracle');
  });

  it('librarianAgent has read + web search permissions', () => {
    expect(librarianAgent.permissions.default).toBe('deny');
    const patterns = librarianAgent.permissions.rules.map((r) => r.pattern);
    expect(patterns).toEqual(expect.arrayContaining(['web-search', 'web-fetch']));
    expect(patterns).not.toContain('terminal.*');
    expect(patterns).not.toContain('code-lookup');
    expect(librarianAgent.type).toBe('librarian');
  });

  it('all pre-defined agents have unique IDs', () => {
    const ids = BUILTIN_AGENT_PROFILES.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(BUILTIN_AGENT_PROFILES)('$id supplies one system instruction and a single executable definition', agent => {
    const definition = agentDefinitionForRole(agent);
    expect(Object.keys(definition).sort()).toEqual(['contributions', 'description', 'id', 'name', 'permissions', 'version']);
    expect(definition.id).toBe(`memeloop:${agent.type}`);
    expect(definition.name).toBe(agent.name);
    expect(definition.permissions).toEqual(agent.permissions);
    expect(definition.contributions?.prompts).toStrictEqual([{ id: 'system', role: 'system', text: expect.stringMatching(/\S/) }]);
    expect(definition.description).not.toBe(definition.contributions?.prompts?.[0].text);
  });
});
