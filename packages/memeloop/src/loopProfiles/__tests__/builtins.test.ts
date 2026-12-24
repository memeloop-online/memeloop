import { describe, expect, it } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { resolveAgentLoopCapabilities } from '../../loopAPI/profileRunner.js';
import { getBuiltinLoopProfile, getBuiltinLoopProfiles } from '../loadBuiltins.js';

describe('built-in loop profile tool configuration', () => {
  it.each(getBuiltinLoopProfiles())('$id delegates tool disclosure to the default MJS', async profile => {
    expect(profile.loopId).toBe('agent-tool-loop');
    expect(profile.scriptReference).toEqual({ kind: 'builtin', id: 'builtin:agent-tool-loop/default' });
    expect(profile).not.toHaveProperty('tools');
    expect(profile).not.toHaveProperty('agentTools');
    expect(profile).not.toHaveProperty('plugins');
    expect(profile.agentFrameworkConfig?.plugins).toEqual([]);
    const capabilities = await resolveAgentLoopCapabilities({ storage: createTestStorage() }, { definitionId: profile.id });
    expect(capabilities.toolDisclosure).toBe('script');
  });

  it('keeps the general assistant operating contract in its editable system prompt', () => {
    const defaultProfile = getBuiltinLoopProfile('memeloop:general-assistant');
    expect(defaultProfile?.systemPrompt).toContain(
      'Treat the user request as the active goal',
    );
    expect(defaultProfile?.systemPrompt).toContain('Treat every host capability as optional');
    expect(defaultProfile?.systemPrompt).toContain(
      'Never claim that an action succeeded',
    );
    expect(defaultProfile?.systemPrompt).toContain("provider's native tool-calling interface");
    expect(defaultProfile?.systemPrompt).not.toContain('<tool_use');
    expect(defaultProfile?.version).toBe('1.4.0');
    expect(defaultProfile?.systemPrompt).toContain('await tools.describe(name)');
    expect(defaultProfile?.systemPrompt).toContain('updateConversationIdentity');
    expect(defaultProfile?.systemPrompt).toContain('When the executor offers a local TiddlyWiki for memory');
    expect(defaultProfile?.systemPrompt).toContain('[[links]]');
    expect(defaultProfile?.systemPrompt).toContain("conversation workspace's board tool");
    expect(defaultProfile?.systemPrompt).not.toContain('wiki-search');
    expect(
      defaultProfile?.agentFrameworkConfig?.prompts?.find(
        (prompt) => prompt.id === 'builtin-system',
      )?.text,
    ).toBe(defaultProfile?.systemPrompt);
  });

  it.each([
    ['code-assistant', '代码助手', 'senior software engineer'],
    ['frontend-ui-ux', 'Frontend UI/UX', 'designer-turned-developer'],
    ['git-master', 'Git Master', 'Git Safety Protocol'],
    ['playwright', 'Playwright', 'browser automation with Playwright'],
  ])('preserves the %s specialty without assuming a specific host tool catalog', (id, name, specialty) => {
    const profile = getBuiltinLoopProfile(`memeloop:${id}`);
    expect(profile?.name).toBe(name);
    expect(profile?.systemPrompt).toContain(specialty);
    expect(profile?.systemPrompt).not.toMatch(/file\.read|file\.search|terminal\.execute|browser_navigate|Available Playwright MCP Tools/);
  });
});
