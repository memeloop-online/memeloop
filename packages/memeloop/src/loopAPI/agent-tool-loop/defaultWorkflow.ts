import * as workflow from '../../loops/agent-tool-loop/default.mjs';
import type { WorkflowContributionPoints, WorkflowSettings } from '../types.js';
import { snapshotWorkflowCapabilities } from '../workflowCapabilities.js';
import type { WorkflowHooks } from '../workflowHooks.js';
import type { AgentToolLoopScript, AgentToolLoopState } from './contracts.js';
import type { ContextSlice, WorkflowCompactionPolicy } from './workflowCompaction.js';

// Keep the published declarations independent of the bundled MJS source.
export type CompactionInstruction = (info?: Pick<ContextSlice, 'keepIndex' | 'firstRetained' | 'toolCallId'>) => string;
export type DefaultCompactionFactory = (settings?: WorkflowSettings, hooks?: WorkflowHooks) => WorkflowCompactionPolicy;

// The direct/mobile entry must never import the dynamic module loader.
export const defaultWorkflowCapabilities = snapshotWorkflowCapabilities(workflow.capabilities);
export const defaultWorkflowScript: AgentToolLoopScript = workflow.default;
export const defaultContributionPoints: WorkflowContributionPoints = workflow.contributionPoints;
export const decideToolProgress: NonNullable<AgentToolLoopState['toolProgress']> = workflow.decideToolProgress;
export const compactionInstruction: CompactionInstruction = workflow.compactionInstruction;
export const createDefaultCompactionPolicy: DefaultCompactionFactory = workflow.createCompactionPolicy;
