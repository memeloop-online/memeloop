import * as workflow from '../../loops/agent-tool-loop/default.mjs';
import type { WorkflowContributionPoints, WorkflowSettings } from '../types.js';
import { snapshotWorkflowCapabilities } from '../workflowCapabilities.js';
import type { AgentToolLoopScript, AgentToolLoopState } from './contracts.js';
import type { WorkflowCompactionPolicy } from './workflowCompaction.js';

// The direct/mobile entry must never import the dynamic module loader.
export const defaultWorkflowCapabilities = snapshotWorkflowCapabilities(workflow.capabilities);
export const defaultWorkflowScript: AgentToolLoopScript = workflow.default;
export const defaultContributionPoints: WorkflowContributionPoints = workflow.contributionPoints;
export const decideToolProgress: NonNullable<AgentToolLoopState['toolProgress']> = workflow.decideToolProgress;
export const compactionInstruction: WorkflowCompactionPolicy['instruction'] = workflow.compactionInstruction;
export const createDefaultCompactionPolicy: (settings?: WorkflowSettings) => WorkflowCompactionPolicy = workflow.createDefaultCompactionPolicy;
