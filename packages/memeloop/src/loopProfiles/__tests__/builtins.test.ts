import { describe, expect, it } from 'vitest';

import { getBuiltinLoopProfiles } from '../loadBuiltins.js';

describe('built-in loop profile tool configuration', () => {
  it('ships the default assistant with explicit host agentTools', () => {
    const defaultProfile = getBuiltinLoopProfiles().find(
      (p) => p.id === 'memeloop:general-assistant',
    );
    expect(defaultProfile?.plugins?.map((plugin) => plugin.id)).toEqual([
      'builtin:mcp-client',
      'builtin:mcp-forward',
      'builtin:spawn-agent',
      'builtin:ask-question',
      'builtin:conversation-send',
      'builtin:conversation-inbox-read',
    ]);
    expect(defaultProfile?.agentTools?.map((tool) => tool.toolId)).toEqual([
      'mcpClient',
      'spawnAgent',
      'ask-question',
    ]);

    expect(defaultProfile?.systemPrompt).toContain(
      'Treat the user request as the active goal',
    );
    expect(defaultProfile?.systemPrompt).toContain('Treat every host capability as optional');
    expect(defaultProfile?.systemPrompt).toContain(
      'Never claim that an action succeeded',
    );
    expect(defaultProfile?.systemPrompt).toContain("provider's native tool-calling interface");
    expect(defaultProfile?.systemPrompt).not.toContain('<tool_use');
    expect(defaultProfile?.version).toBe('1.3.0');
    expect(defaultProfile?.systemPrompt).toContain('When the executor offers a local TiddlyWiki for memory');
    expect(defaultProfile?.systemPrompt).toContain('[[links]]');
    expect(defaultProfile?.systemPrompt).toContain("conversation workspace's board tool");
    expect(defaultProfile?.tools).not.toEqual(
      expect.arrayContaining(['workspacesList', 'wikiSearch', 'wikiOperation']),
    );
    expect(defaultProfile?.systemPrompt).not.toContain('wiki-search');
    expect(
      defaultProfile?.agentFrameworkConfig?.prompts?.find(
        (prompt) => prompt.id === 'builtin-system',
      )?.text,
    ).toBe(defaultProfile?.systemPrompt);

    const mcpTool = defaultProfile?.agentTools?.find(
      (tool) => tool.toolId === 'mcpClient',
    );
    expect(mcpTool?.parameters?.mcpClientParam).toMatchObject({
      useHostServer: true,
      toolListPosition: { targetId: 'builtin-system', position: 'after' },
    });
    expect(
      defaultProfile?.agentTools?.find(tool => tool.toolId === 'ask-question')?.parameters,
    ).toEqual({
      'ask-questionParam': {
        toolListPosition: { targetId: 'builtin-system', position: 'after' },
      },
    });
  });

  it('keeps code assistant tools explicit instead of relying on runtime global injection', () => {
    const codeProfile = getBuiltinLoopProfiles().find((p) => p.id === 'memeloop:code-assistant');
    expect(codeProfile?.plugins?.map((plugin) => plugin.id)).toEqual(
      expect.arrayContaining([
        'builtin:mcp-client',
        'builtin:mcp-forward',
        'builtin:spawn-agent',
        'builtin:ask-question',
      ]),
    );
    expect(codeProfile?.agentTools?.map((tool) => tool.toolId)).toEqual([
      'workspacesList',
      'mcpClient',
      'spawnAgent',
      'ask-question',
      'getErrors',
      'webFetch',
    ]);
  });

  it('uses canonical builtin tool ids and matching configuration keys in every profile', () => {
    for (const profile of getBuiltinLoopProfiles()) {
      expect(profile.tools).not.toEqual(
        expect.arrayContaining(['modelContextProtocol', 'askQuestion']),
      );
      for (const tool of profile.agentTools ?? []) {
        expect(tool.toolId).not.toMatch(/^(modelContextProtocol|askQuestion)$/);
        expect(Object.keys(tool.parameters ?? {})).toEqual([`${tool.toolId}Param`]);
      }
      for (const plugin of profile.plugins ?? []) {
        const providedToolIds: Record<string, string> = {
          'builtin:mcp-client': 'mcpClient',
          'builtin:mcp-forward': 'mcpForward',
          'builtin:spawn-agent': 'spawnAgent',
          'builtin:ask-question': 'ask-question',
        };
        const providedToolId = providedToolIds[plugin.id];
        if (providedToolId) expect(profile.tools).toContain(providedToolId);
      }
    }
  });
});
