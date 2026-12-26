import { getBuiltinAgentToolLoopModule } from '../../loops/agent-tool-loop/builtinLoopModules.js';
import { builtinAgentToolLoopSources, getBuiltinAgentToolLoopSource } from '../../loops/agent-tool-loop/builtinLoopSources.js';
import { createBuiltinAgentLoopScriptLoader } from '../scriptLoader.js';
import type { AgentToolLoopScript } from './loop.js';

export const loadAgentToolLoopScript = createBuiltinAgentLoopScriptLoader<AgentToolLoopScript>({
  sources: builtinAgentToolLoopSources,
  getBuiltinScriptModule: getBuiltinAgentToolLoopModule,
  getBuiltinScriptSource: getBuiltinAgentToolLoopSource,
  scriptType: 'AgentToolLoop script',
});
