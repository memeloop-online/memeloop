import { describe, expect, it } from 'vitest';

import { LoopRegistryImpl } from '../../loopAPI/registry.js';
import { getBuiltinPersonas, registerBuiltinPersonas } from '../loadBuiltins.js';
import { MissingPersonaToolCapabilityError, PERSONA_TOOL_CAPABILITY_MISSING, resolvePersonaCapabilities } from '../resolveCapabilities.js';

function capabilities(toolIds: readonly string[]) {
  const registered = new Set(toolIds);
  return {
    hasTool: (toolId: string) => registered.has(toolId),
    listTools: () => [...registered],
  };
}

describe('resolvePersonaCapabilities', () => {
  it('resolves every bundled persona without any host tools', () => {
    const loopRegistry = new LoopRegistryImpl();
    registerBuiltinPersonas(loopRegistry);

    for (const persona of getBuiltinPersonas()) {
      const profile = resolvePersonaCapabilities({ profileId: persona.id, loopRegistry, toolRegistry: capabilities([]) });
      expect(profile).toStrictEqual(persona);
      expect(profile.toolPolicy).toBeUndefined();
    }
  });

  it('does not require missing tools selected through a disabled group or a spelling alias', () => {
    const loopRegistry = new LoopRegistryImpl();
    const profileId = 'notes';
    loopRegistry.registerProfile({
      id: profileId,
      name: 'Notes',
      description: '',
      toolPolicy: { allowedTools: ['notes', 'writeNote', 'write-note', 'readNote'], disabledTools: ['notes'] },
    });
    const toolRegistry = { ...capabilities(['readNote']), getToolCallNames: (id: string) => id === 'notes' ? ['writeNote'] : [] };
    expect(resolvePersonaCapabilities({ profileId, loopRegistry, toolRegistry }).id).toBe(profileId);
  });

  it('fails closed with a typed error listing exact missing capabilities', () => {
    const loopRegistry = new LoopRegistryImpl();
    loopRegistry.registerProfile({
      id: 'required-tools',
      name: 'Required tools',
      description: '',
      toolPolicy: { allowedTools: ['ask-question', 'conversation-read-messages', 'conversation-send', 'mcp-discover', 'disabled'], disabledTools: ['disabled'] },
    });

    expect(() =>
      resolvePersonaCapabilities({
        profileId: 'required-tools',
        loopRegistry,
        toolRegistry: capabilities(['mcp-call', 'agent-delegate']),
      })
    ).toThrowError(expect.objectContaining({
      code: PERSONA_TOOL_CAPABILITY_MISSING,
      missingToolIds: ['ask-question', 'conversation-read-messages', 'conversation-send', 'mcp-discover'],
    }));

    try {
      resolvePersonaCapabilities({
        profileId: 'required-tools',
        loopRegistry,
        toolRegistry: capabilities(['mcp-call', 'agent-delegate']),
      });
    } catch (error) {
      expect(error).toBeInstanceOf(MissingPersonaToolCapabilityError);
    }
  });

  it('returns a detached, deeply immutable profile snapshot', () => {
    const loopRegistry = new LoopRegistryImpl();
    registerBuiltinPersonas(loopRegistry);
    const profile = resolvePersonaCapabilities({
      profileId: 'memeloop:general-assistant',
      loopRegistry,
      toolRegistry: capabilities([
        'mcp-call',
        'mcp-discover',
        'agent-delegate',
        'ask-question',
        'conversation-send',
        'conversation-read-messages',
      ]),
    });

    expect(Object.isFrozen(profile)).toBe(true);
    const prompts = profile.contributions!.prompts!;
    expect(Object.isFrozen(prompts)).toBe(true);
    expect(Object.isFrozen(prompts[0])).toBe(true);
    expect(() => prompts.push({ id: 'extra' })).toThrow();
    expect(loopRegistry.getProfile(profile.id)?.contributions?.prompts).toHaveLength(1);
  });

  it('does not invoke accessors returned by a third-party loop registry', () => {
    let getterCalls = 0;
    const hostile = Object.create(null) as Record<string, unknown>;
    Object.defineProperties(hostile, {
      id: { enumerable: true, value: 'hostile-profile' },
      name: { enumerable: true, value: 'Hostile profile' },
      description: { enumerable: true, value: '' },
      toolPolicy: {
        enumerable: true,
        get: () => {
          getterCalls += 1;
          return { allowedTools: ['terminal'] };
        },
      },
    });

    expect(() =>
      resolvePersonaCapabilities({
        profileId: 'hostile-profile',
        loopRegistry: { getProfile: () => hostile as never },
        toolRegistry: capabilities(['terminal']),
      })
    ).toThrow();
    expect(getterCalls).toBe(0);
  });
});
