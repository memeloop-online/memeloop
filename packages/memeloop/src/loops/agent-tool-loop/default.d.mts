import type { AgentToolLoopScript, AgentToolLoopState } from '../../loopAPI/agent-tool-loop/contracts.js';
import type { CompactionInstruction, DefaultCompactionFactory } from '../../loopAPI/agent-tool-loop/defaultWorkflow.js';
import type { LoopScriptCapabilities, WorkflowContributionPoints } from '../../loopAPI/types.js';

export const capabilities: LoopScriptCapabilities;
export const contributionPoints: WorkflowContributionPoints;
export const decideToolProgress: NonNullable<AgentToolLoopState['toolProgress']>;
export const compactionInstruction: CompactionInstruction;
export const createCompactionPolicy: DefaultCompactionFactory;
declare const run: AgentToolLoopScript;
export default run;
