import type { GoalScriptClient } from '../../agent-management/goal.js';
import type { AgentDefinition } from '../../agent/types.js';
import type { ResolvedAgentModelRoute } from '../../llm/prepareModelRequest.js';
import type { ScriptContext } from '../../scripts.js';
import type { AgentFrameworkContext } from '../../types.js';
import type { AgentStopData } from '../hooks/types.js';
import type { AgentLoopScriptReference } from '../scriptLoader.js';
import type { AgentLoopGenerator, AgentLoopInput, AgentLoopRuntime, AgentLoopScriptPolicy, AgentLoopStep, LoopProfile, WorkflowSettings } from '../types.js';
import type { WorkflowHooks } from '../workflowHooks.js';
import type { Persona } from '../workflowProfile.js';
import type { ToolProgressGuardState } from './toolProgressGuard.js';
import type { WorkflowCompactionPolicy } from './workflowCompaction.js';

export type LoadAgentToolLoopScriptOptions = AgentLoopScriptPolicy;

export type AgentToolLoopScriptReference = AgentLoopScriptReference;

export interface AgentToolLoopContext extends AgentFrameworkContext {
  profile?: LoopProfile;
  runtime?: Partial<AgentLoopRuntime>;
  script?: AgentToolLoopScript;
  loadScript?: (
    script: AgentToolLoopScriptReference,
    context: AgentToolLoopContext,
  ) => AgentToolLoopScript | Promise<AgentToolLoopScript>;
  scriptPolicy?: LoadAgentToolLoopScriptOptions;
}

export interface AgentToolLoopState {
  workflowSettings?: WorkflowSettings;
  compaction?: WorkflowCompactionPolicy;
  toolProgress?: (facts: { repeatedCalls: number; unchangedResults: number; exactThreshold?: number; sameToolThreshold?: number }) => string | undefined;
  iteration: number;
  recentToolCalls: string[];
  toolProgressGuard: ToolProgressGuardState;
  agentStarted: boolean;
  agentStopped: boolean;
  stopReason?: AgentStopData['reason'];
  definitionId?: string;
  definition?: AgentDefinition;
  modelRoute?: ResolvedAgentModelRoute;
}

export interface AgentToolLoopTurnStartResult {
  action: 'continue' | 'stop';
  step?: AgentLoopStep;
}

export interface AgentToolLoopIterationResult {
  action: 'continue' | 'stop';
  reason?: AgentStopData['reason'];
  /** Only a model's concluding response is eligible for a workflow review. */
  finalMessageId?: string;
}

export type AgentToolLoopIterationGenerator = AsyncGenerator<AgentLoopStep, AgentToolLoopIterationResult, void>;

export interface AgentToolLoopScriptContext {
  hooks: WorkflowHooks;
  /** Workflow-only operations supplied by this host, distinct from model-facing tools. */
  tools: ScriptContext<unknown>['tools'];
  /** Tool outcomes only, including nested calls; no arguments or result bodies. */
  toolActivity: () => readonly { name: string; succeeded: number; failed: number }[];
  /** Check the root turn's receipt before asking a hook to produce another input. */
  appendWorkflowInput: (state: AgentToolLoopState, point: string, produce: () => Promise<string | undefined>) => Promise<boolean>;
  /** Explicit lifecycle decisions for this run's persistent goal. */
  goal?: GoalScriptClient;
  /** The host turn input. `input.message` is the user prompt for this turn. */
  input: AgentLoopInput;
  /** Full host context for advanced integrations. Prefer the primitive helpers below. */
  context: AgentToolLoopContext;
  /** Active profile selected by the registry/runtime. */
  profile?: LoopProfile;
  /** Portable contributions, without host tool grants, for a workflow with an explicit script reference. */
  readonly persona?: Persona;
  /** Create mutable loop state for one turn. Scripts can store it in checkpoints if they implement resume. */
  createState: () => AgentToolLoopState;
  /** Persist the user turn and run pre-agent hooks. Returns a blocking step when a hook stops the turn. */
  startTurn: (state: AgentToolLoopState) => Promise<AgentToolLoopTurnStartResult>;
  /** Freeze and append pending references at the next safe model-request boundary. */
  freezeInbox: (state: AgentToolLoopState) => Promise<void>;
  /** Run exactly one LLM/tool iteration. The script owns the surrounding loop policy. */
  runIteration: (state: AgentToolLoopState) => AgentToolLoopIterationGenerator;
  /**
   * Refresh the durable definition snapshot used by the current turn.
   *
   * Hosts may persist prompt edits while a scripted loop is still running.
   * Calling this primitive between iterations makes the next prompt build use
   * that latest snapshot without teaching scripts how to read host storage.
   */
  refreshDefinition: (state: AgentToolLoopState) => Promise<AgentDefinition>;
  /** Run AgentStop hooks once. Pass a reason when stopping because of an error outside `runIteration`. */
  stopTurn: (state: AgentToolLoopState, reason?: AgentStopData['reason']) => Promise<void>;
  /** Emit a raw loop step upstream. */
  emit: (step: AgentLoopStep) => void;
  /** Emit a user-visible message or step. */
  finish: (message: string | AgentLoopStep) => void;
  /** True when host cancellation has been requested for this conversation. */
  isCancelled: () => boolean;
  /** Write an observability event through the runtime and host logger. */
  log: (event: string, data?: Record<string, unknown>) => void;
}

export type AgentToolLoopScriptResult =
  | AgentLoopGenerator
  | AgentLoopStep
  | AgentLoopStep[]
  | string
  | undefined;

export type AgentToolLoopScript = (
  scriptContext: AgentToolLoopScriptContext,
) => AgentToolLoopScriptResult | Promise<AgentToolLoopScriptResult>;
