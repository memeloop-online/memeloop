import { describe, expect, it } from 'vitest';

import { tiddlerToAgentDefinition } from '../../agent/tiddlerTemplateConverter.js';
import { registerBuiltinLoops } from '../../loopAPI/plugins/builtinLoopsPlugin.js';
import { LoopRegistryImpl } from '../../loopAPI/registry.js';
import type { AgentLoopStep, LoopProfile } from '../../loopAPI/types.js';
import type { AgentFrameworkConfig } from '../../promptUtilities/types.js';
import { mergeAgentToolsIntoFrameworkConfig } from '../hostAgentTools.js';

describe('mergeAgentToolsIntoFrameworkConfig', () => {
  it.each(
    [
      undefined,
      { prompts: [], plugins: [] },
    ] satisfies Array<AgentFrameworkConfig | undefined>,
  )('runs an MJS profile after merging optional framework config %j', async frameworkConfig => {
    const config = mergeAgentToolsIntoFrameworkConfig(frameworkConfig, []);
    expect(config).toEqual({ prompts: [], plugins: [] });
    const profile: LoopProfile = {
      id: 'merged-script',
      name: 'Merged script',
      description: 'Merged framework config',
      loopId: 'agent-agent-loop',
      tools: [],
      agentFrameworkConfig: config,
      scriptReference: { kind: 'source', source: 'export default function run(ctx) { ctx.finish("merged-script-result"); }' },
    };
    const registry = new LoopRegistryImpl();
    registerBuiltinLoops(registry);
    registry.registerProfile(profile);
    const runner = registry.createRunnerForProfile(profile, {
      scriptPolicy: { allowSource: true, scriptLoadGate: { admitScriptLoad: () => ({ allowed: true }) } },
    });
    expect(runner).toBeTypeOf('function');
    const steps: AgentLoopStep[] = [];
    for await (const step of runner!({ conversationId: 'merged-conversation', message: 'Run merged script' })) steps.push(step);
    expect(steps).toContainEqual({ type: 'message', data: 'merged-script-result' });
  });

  it('preserves explicit tool exclusions and workflow inputs without copying obsolete editor fields', () => {
    const config = { prompts: [], plugins: [], disabledTools: ['wikiSearch'], workflowInputs: { brief: '' } };
    const legacy = { ...config, response: [{ text: 'old replacement' }] };
    expect(mergeAgentToolsIntoFrameworkConfig(legacy, [])).toEqual(config);
    const template = tiddlerToAgentDefinition({ title: 'Personal', text: JSON.stringify(legacy) });
    expect(template?.agentFrameworkConfig).toEqual(config);
    expect(legacy.response).toEqual([{ text: 'old replacement' }]);
  });

  it('merges agentTools into existing framework plugins without dropping prompt modifiers', () => {
    const config = mergeAgentToolsIntoFrameworkConfig(
      {
        prompts: [{ id: 'builtin-system', role: 'system', text: 'hello' }],
        plugins: [
          { id: 'custom-modifier', toolId: 'customModifier' },
          { id: 'wikiSearch-default', toolId: 'wikiSearch', wikiSearchParam: { sourceType: 'old' } },
        ],
      },
      [
        {
          toolId: 'wikiSearch',
          parameters: {
            wikiSearchParam: {
              sourceType: 'wiki',
              toolListPosition: { targetId: 'builtin-system', position: 'after' },
            },
          },
        },
        {
          toolId: 'modelContextProtocol',
          parameters: {
            modelContextProtocolParam: {
              serverUrl: 'http://127.0.0.1:38385/mcp',
            },
          },
        },
      ],
    );

    expect(config.plugins).toEqual([
      { id: 'custom-modifier', toolId: 'customModifier' },
      {
        id: 'wikiSearch-agent-tool',
        toolId: 'wikiSearch',
        enabled: true,
        wikiSearchParam: {
          sourceType: 'wiki',
          toolListPosition: { targetId: 'builtin-system', position: 'after' },
        },
      },
      {
        id: 'modelContextProtocol-agent-tool',
        toolId: 'modelContextProtocol',
        enabled: true,
        modelContextProtocolParam: {
          serverUrl: 'http://127.0.0.1:38385/mcp',
        },
      },
    ]);
  });
});
