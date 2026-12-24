import type { AgentToolLoopScript, AgentToolLoopState } from '../../loopAPI/agent-tool-loop/contracts.js';
import type { WorkflowCompactionPolicy } from '../../loopAPI/agent-tool-loop/workflowCompaction.js';
import type { LoopScriptCapabilities, WorkflowContributionPoints, WorkflowSettings } from '../../loopAPI/types.js';

export const capabilities: LoopScriptCapabilities;
export const contributionPoints: WorkflowContributionPoints;
export const decideToolProgress: NonNullable<AgentToolLoopState['toolProgress']>;
export const compactionInstruction: WorkflowCompactionPolicy['instruction'];
export function createDefaultCompactionPolicy(settings?: WorkflowSettings): WorkflowCompactionPolicy;
declare const run: AgentToolLoopScript;
export default run;
