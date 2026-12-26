import { getBuiltinAgentAgentLoopModule } from '../../loops/agent-agent-loop/builtinLoopModules.js';
import { builtinAgentAgentLoopSources, getBuiltinAgentAgentLoopSource } from '../../loops/agent-agent-loop/builtinLoopSources.js';
import { createBuiltinAgentLoopScriptLoader } from '../scriptLoader.js';
import type { AgentAgentLoopScript } from './loop.js';

export const loadAgentAgentLoopScript = createBuiltinAgentLoopScriptLoader<AgentAgentLoopScript>({
  sources: builtinAgentAgentLoopSources,
  getBuiltinScriptModule: getBuiltinAgentAgentLoopModule,
  getBuiltinScriptSource: getBuiltinAgentAgentLoopSource,
  scriptType: 'AgentAgentLoop script',
});
