/**
 * AgentAgent_Loop — a loop that orchestrates child agents.
 *
 * This loop does NOT call the LLM directly. Instead it coordinates child agents:
 * - running a child agent and feeding its result to another child agent (review / verify)
 * - splitting work across multiple parallel child agents
 * - looping back to a child agent with feedback when a reviewer rejects the output
 *
 * The loop script (.mjs) holds the orchestration logic. This file provides the
 * runtime that invokes the script and manages child agent runs.
 */

import { bindGoalScriptClient, type GoalScriptClient, type GoalToolHost } from '../../agent-management/goal.js';
import { type AgentClient, createAgentClient } from '../../orchestration/agentClient.js';
import type { AgentOrchestrationClient } from '../../orchestration/client.js';
import { OrchestrationError } from '../../orchestration/errors.js';
import { createScriptDeploymentClient, type ScriptDeploymentClient } from '../../orchestration/scripts/scriptDeploymentPipeline.js';
import type { ScriptContext } from '../../scripts.js';
import { getLoadedScriptCapabilities, getLoadedScriptCheckpointBinding } from '../scriptLoader.js';
import { type AgentLoopScriptResult, messageStep } from '../scriptRuntime.js';
import type { AgentDefinition, AgentLoopDefinition, AgentLoopGenerator, AgentLoopInput, AgentLoopRuntime, AgentLoopScriptPolicy, AgentLoopStep, WorkflowReference } from '../types.js';
import { workflowRunSettings } from '../workflowCapabilities.js';
import { type Persona, toPersona } from '../persona.js';
import { loadAgentAgentLoopScript, resolveCompaction } from './scriptLoader.js';
import { createWorkflowSteps } from './workflowSteps.js';
import { bindWorkflowTools, createAgentWorkflowTools, workflowCancelled } from './workflowTools.js';

const LOOP_ID = 'agent-agent-loop';
const LOOP_NAME = 'AgentAgent Loop';
const LOOP_DESC = 'Orchestrates child agents to collaborate on a task. Supports sequential chaining, parallel execution, and feedback loops.';

/**
 * Typed API passed to an agent orchestration script.
 *
 * The API is intentionally primitive: scripts decide the workflow shape, role
 * names, approval rules, retry limits, and delivery gates. This runtime only
 * handles child-agent execution, progress events, cancellation, state, and
 * checkpoints.
 */
export interface AgentAgentScriptContext {
  /** The parent turn input. `input.message` is the user's original goal. */
  input: AgentLoopInput;
  /** Host/runtime context for advanced integrations. Prefer the typed helpers below when possible. */
  context: AgentAgentLoopContext;
  /** Active profile. Scripts may define their own workflow-specific metadata keys here. */
  profile?: AgentDefinition;
  /** Portable contributions shared by direct and orchestrating workflows. */
  readonly persona?: Persona;
  /** Discover and call individual operations. Compose them with Promise.all or for...of. */
  tools: ScriptContext<unknown>['tools'];
  /** Low-level runtime hooks. Prefer `tools`, `state`, `checkpoint`, and `emit`. */
  runtime?: Partial<AgentLoopRuntime>;
  /** Policy-scoped declarative manager facade. It never exposes raw infrastructure drivers or secrets. */
  orchestration?: AgentOrchestrationClient;
  /** Typed resource lifecycle operations, including workload lookup and deletion. */
  agentClient?: AgentClient;
  /**
   * Declarative generated-script deployment (plan 24.14). The script declares
   * placement and lifecycle; trust, interface ceilings, and persistence are
   * host-bound. Undefined when the host provides no deployment configuration.
   */
  scriptClient?: ScriptDeploymentClient;
  /** Explicit completion/block decisions for the current persistent goal. */
  goal?: GoalScriptClient;
  /** Emit a raw loop step upstream. Child tools already emit progress. */
  emit: (step: AgentLoopStep) => void;
  /** Emit a user-visible message or step and end the script's work. */
  finish: (message: string | AgentLoopStep) => void;
  /** True when the host cancelled this parent run. Long-running scripts should check this between phases. */
  isCancelled: () => boolean;
  /** Write an observability event through the host runtime logger. */
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Per-run persistent state scoped by the host runtime. */
  state: AgentLoopRuntime['state'];
  /** Record a resumable milestone for long workflows. */
  checkpoint: AgentLoopRuntime['checkpoint'];
  /** Read a milestone recorded by an earlier process and skip completed work. */
  loadCheckpoint: AgentLoopRuntime['loadCheckpoint'];
}

/** Host entries are passed through to the script, which owns role and batch semantics. */
export type AgentAgentConfigEntry =
  | string
  | ({
    profileId: string;
    prompt?: string;
    conversationId?: string;
    runId?: string;
    label?: string;
  } & Record<string, unknown>);

export type AgentAgentLoopScript = (
  context: AgentAgentScriptContext,
) => AgentLoopScriptResult | Promise<AgentLoopScriptResult>;

export interface AgentAgentLoopContext {
  [key: string]: unknown;
  profile?: AgentDefinition;
  getWorkflowSettings?: Parameters<typeof workflowRunSettings>[2];
  runtime?: Partial<AgentLoopRuntime>;
  goals?: GoalToolHost;
  agents?: AgentAgentConfigEntry[];
  script?: AgentAgentLoopScript;
  loadScript?: (
    workflow: WorkflowReference,
    context: AgentAgentLoopContext,
  ) => AgentAgentLoopScript | Promise<AgentAgentLoopScript>;
  scriptPolicy?: AgentLoopScriptPolicy;
}

function createScriptContext(
  input: AgentLoopInput,
  context: AgentAgentLoopContext,
  emit: (step: AgentLoopStep) => void,
): AgentAgentScriptContext {
  const host = createAgentWorkflowTools({ input, context, emit });
  const tools = bindWorkflowTools(host, input.signal);

  const log = (event: string, data?: Record<string, unknown>): void => {
    context.runtime?.log?.(event, data);
  };

  const isCancelled = (): boolean => workflowCancelled(input, context);

  const agentClient = context.runtime?.orchestration ? createAgentClient(context.runtime.orchestration) : undefined;
  const scriptClient = context.runtime?.scriptDeployment ? createScriptDeploymentClient(context.runtime.scriptDeployment) : undefined;

  return {
    input,
    context,
    tools,
    profile: context.profile,
    get persona() {
      return context.profile ? toPersona(context.profile) : undefined;
    },
    runtime: context.runtime,
    orchestration: context.runtime?.orchestration,
    agentClient,
    scriptClient,
    goal: bindGoalScriptClient(context.goals, input),
    emit,
    finish: message => {
      emit(typeof message === 'string' ? messageStep(message) : message);
    },
    isCancelled,
    log,
    state: context.runtime?.state ?? {
      get: async () => {
        throw new OrchestrationError({ code: 'UNSUPPORTED', message: 'durable loop state is unavailable', retryable: false });
      },
      set: async () => {
        throw new OrchestrationError({ code: 'UNSUPPORTED', message: 'durable loop state is unavailable', retryable: false });
      },
      update: async () => {
        throw new OrchestrationError({ code: 'UNSUPPORTED', message: 'durable loop state is unavailable', retryable: false });
      },
    },
    checkpoint: context.runtime?.checkpoint ?? (async () => {
      throw new OrchestrationError({ code: 'UNSUPPORTED', message: 'durable loop checkpoints are unavailable', retryable: false });
    }),
    loadCheckpoint: context.runtime?.loadCheckpoint ?? (async () => {
      throw new OrchestrationError({ code: 'UNSUPPORTED', message: 'durable loop checkpoints are unavailable', retryable: false });
    }),
  };
}

async function* runScript(
  script: AgentAgentLoopScript,
  input: AgentLoopInput,
  context: AgentAgentLoopContext,
): AgentLoopGenerator {
  const { emit, stream } = createWorkflowSteps(context.runtime?.emit);
  const scriptContext = createScriptContext(input, context, emit);
  yield* stream(Promise.resolve().then(() => script(scriptContext)));
}

function asAgentAgentContext(context: { [key: string]: unknown }): AgentAgentLoopContext {
  return context as AgentAgentLoopContext;
}

async function resolveScript(
  context: AgentAgentLoopContext,
): Promise<AgentAgentLoopScript | undefined> {
  if (context.script) return context.script;
  const workflow = context.profile?.workflow;
  if (workflow) {
    if (context.loadScript) return context.loadScript(workflow, context);
    return loadAgentAgentLoopScript(workflow, context.scriptPolicy);
  }
  return undefined;
}

/**
 * Create the AgentAgent_Loop definition and register it with the loop registry.
 */
export function createAgentAgentLoopDefinition(): AgentLoopDefinition {
  return {
    id: LOOP_ID,
    name: LOOP_NAME,
    description: LOOP_DESC,
    resolveCompaction,
    resolveCapabilities: async ({ profile, scriptPolicy }) => {
      if (!profile.workflow) return {};
      const script = await loadAgentAgentLoopScript(profile.workflow, scriptPolicy);
      return getLoadedScriptCapabilities(script) ?? {};
    },
    createRunner: (rawContext) => {
      return async function* agentAgentLoop(input) {
        const context = asAgentAgentContext(rawContext);
        const script = await resolveScript(context);

        yield {
          type: 'thinking',
          data: { status: 'agent-agent-loop-loop-started', conversationId: input.conversationId },
        };
        context.runtime?.log?.('agent-agent-loop-loop-started', {
          conversationId: input.conversationId,
          profileId: context.profile?.id,
        });

        if (script) {
          const capabilities = getLoadedScriptCapabilities(script);
          if (capabilities?.settings || capabilities?.sendModes?.length) {
            input = { ...input, workflowSettings: await workflowRunSettings(capabilities, context.profile, context.getWorkflowSettings, input.workflowSettings) };
          }
          const checkpointBinding = getLoadedScriptCheckpointBinding(
            script,
            context.profile,
            input.runId,
          );
          if (checkpointBinding) context.runtime?.bindScriptCheckpoint?.(checkpointBinding);
          yield* runScript(script, input, context);
          yield {
            type: 'thinking',
            data: { status: 'completed', conversationId: input.conversationId },
          };
          return;
        }

        yield {
          type: 'thinking',
          data: { status: 'script-missing', conversationId: input.conversationId },
        };
        yield {
          type: 'message',
          data: 'AgentAgentLoop requires profile.workflow or an injected context.script.',
        };
        yield {
          type: 'thinking',
          data: { status: 'completed', conversationId: input.conversationId },
        };
      };
    },
  };
}

/** Export loop id for consumers. */
export function getAgentAgentLoopId(): string {
  return LOOP_ID;
}
