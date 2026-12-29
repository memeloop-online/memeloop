/**
 * Resolves host definitions and constructs profile runners with their plugin,
 * checkpoint, cancellation, and nested-script execution context.
 */
import { agentDefinitionForRole } from '../agent/agentProfiles.js';
import { domainSeparatedCanonicalJsonBytes } from '../encoding/canonicalJson.js';
import { getBuiltinPersona } from '../personas/loadBuiltins.js';
import type { ControlLeaseIdentity } from '../orchestration/controlStore.js';
import { portableSha256Hex } from '../storage/atomicAgentRetry.js';
import { ToolApprovalBroker } from '../tools/approval.js';
import { QuestionWaitBroker } from '../tools/builtins/questionWaitRegistry.js';
import { RuntimeToolRegistry } from '../tools/runtimeToolRegistry.js';
import { ToolSchemaRegistry } from '../tools/schemaRegistry.js';
import type { WorkflowContext, ResolveAgentDefinitionOptions } from '../types.js';
import { appendLocalMessageEvent, requireLocalNodeId } from './agent-tool-loop/localMessageEvent.js';
import { HookRegistry } from './hooks/registry.js';
import { registerBuiltinLoops } from './plugins/builtinLoopsPlugin.js';
import { registerBuiltinToolPlugins } from './plugins/builtinToolsPlugin.js';
import { type LoopRegistry, LoopRegistryImpl, validateAgentDefinition } from './registry.js';
import { createScriptCheckpointRuntime } from './scriptCheckpointRuntime.js';
import { createScriptMessagePersistence, type ScriptMessagePersistence } from './scriptMessagePersistence.js';
import type { AgentLoopGenerator, AgentLoopInput, AgentLoopRuntime, LoopCheckpointRecord, AgentDefinition, LoopScriptCapabilities, LoopScriptCheckpoint } from './types.js';
import { workflowHostId } from './persona.js';

export interface CreateAgentLoopRunnerOptions {
  definitionId: string;
  conversationId?: string;
}

export async function resolveDefinitionId(
  context: WorkflowContext,
  conversationId: string,
  explicitDefinitionId?: string,
): Promise<string> {
  const meta = await context.storage.getConversationMeta(conversationId);
  const explicit = explicitDefinitionId?.trim();
  const persisted = meta?.definitionId?.trim();
  if (explicit && persisted && explicit !== persisted) {
    throw new Error(
      `Conversation ${conversationId} belongs to ${persisted}, not ${explicit}`,
    );
  }
  if (explicit) return explicit;
  if (persisted) return persisted;
  throw new Error(
    `Conversation ${conversationId} has no persisted definitionId; callers must provide one explicitly`,
  );
}

/** Persist the immutable profile identity before a script starts a child loop. */
async function ensureConversationDefinition(
  context: WorkflowContext,
  conversationId: string,
  definitionId: string,
): Promise<void> {
  const existing = await context.storage.getConversationMeta(conversationId);
  if (existing) {
    await resolveDefinitionId(context, conversationId, definitionId);
    return;
  }
  await context.storage.appendLocalEvent({
    kind: 'metadataPatch',
    eventId: `metadata:child:${conversationId}`,
    conversationId,
    originNodeId: requireLocalNodeId(context),
    timestamp: Date.now(),
    patch: {
      title: definitionId,
      definitionId,
      executionPeerId: requireLocalNodeId(context),
      isUserInitiated: false,
    },
  });
}

export function getRegisteredAgentDefinition(
  context: Pick<WorkflowContext, 'loopRegistry' | 'agentProfiles'>,
  definitionId: string,
): AgentDefinition | undefined {
  const registered = context.loopRegistry?.getProfile(definitionId);
  if (registered) return registered;
  const agentProfile = context.agentProfiles?.getAgentProfile(definitionId);
  return agentProfile ? validateAgentDefinition(agentDefinitionForRole(agentProfile)) : undefined;
}

export async function resolveAgentDefinition(
  context: Pick<WorkflowContext, 'loopRegistry' | 'agentProfiles' | 'resolveAgentDefinition' | 'storage'>,
  definitionId: string,
  options?: ResolveAgentDefinitionOptions,
): Promise<AgentDefinition | null> {
  const registered = getRegisteredAgentDefinition(context, definitionId);
  if (registered) return registered;
  const definition = (context.resolveAgentDefinition
    ? await context.resolveAgentDefinition(definitionId, options)
    : null) ?? await context.storage.getAgentDefinition(definitionId);
  if (definition) return validateAgentDefinition(definition);
  return getBuiltinPersona(definitionId) ?? null;
}

async function createProfileRunner(
  context: WorkflowContext,
  definitionId: string,
  runtime?: Partial<AgentLoopRuntime>,
  conversationId?: string,
): Promise<((input: AgentLoopInput) => AgentLoopGenerator) | null> {
  const profile = await resolveAgentDefinition(
    context,
    definitionId,
    conversationId === undefined ? undefined : { conversationId },
  );
  if (!profile) return null;
  return createAgentProfileRunner(context, profile, runtime);
}

export function installRuntimePlugins(
  loopRegistry: LoopRegistry,
  target: { [key: string]: unknown },
): () => void {
  const disposers: Array<() => void> = [];
  try {
    for (const plugin of loopRegistry.listPlugins()) {
      if (plugin.activationScope !== 'runtime') continue;
      disposers.push(loopRegistry.installPluginsForLoop(
        plugin.targetLoopId ?? '*',
        target,
        [plugin.id],
      ));
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        'Runtime plugin activation failed and rollback was incomplete',
        { cause: error },
      );
    }
    throw error;
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const errors: unknown[] = [];
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Runtime plugin cleanup failed');
  };
}

/**
 * Create a loop runner for an already-resolved profile. Registers builtin
 * loops/tools and threads the host script policy through, exactly
 * like the definition-based path.
 */
export async function createAgentProfileRunner(
  context: WorkflowContext,
  profile: AgentDefinition,
  runtime?: Partial<AgentLoopRuntime>,
): Promise<((input: AgentLoopInput) => AgentLoopGenerator) | null> {
  const preparedRuntime = context.tools instanceof RuntimeToolRegistry;
  const loopRegistry = preparedRuntime
    ? context.loopRegistry ?? new LoopRegistryImpl()
    : new LoopRegistryImpl();
  if (!preparedRuntime) {
    for (const loop of context.loopRegistry?.listLoops() ?? []) loopRegistry.registerLoop(loop);
    for (const registeredProfile of context.loopRegistry?.listProfiles() ?? []) {
      loopRegistry.registerProfile(registeredProfile);
    }
    for (const plugin of context.loopRegistry?.listPlugins() ?? []) {
      loopRegistry.registerPlugin(plugin);
    }
  }
  registerBuiltinLoops(loopRegistry);
  registerBuiltinToolPlugins(loopRegistry);
  if (preparedRuntime) {
    return loopRegistry.createRunnerForProfile(profile, {
      ...context,
      runtime,
      scriptPolicy: context.loopScriptPolicy,
      toolRegistry: context.tools,
    });
  }

  return async function* standaloneProfileRunner(input): AgentLoopGenerator {
    const hooks = context.hooks instanceof HookRegistry
      ? context.hooks.fork()
      : context.hooks ?? new HookRegistry();
    const toolSchemas = context.toolSchemas instanceof ToolSchemaRegistry
      ? context.toolSchemas.fork()
      : new ToolSchemaRegistry();
    const promptPlugins = new Map(
      context.promptPlugins ?? context.tools.getPromptPlugins?.() ?? [],
    );
    const tools = new RuntimeToolRegistry(context.tools, promptPlugins, toolSchemas);
    const runtimeId = context.runtimeId ??
      `${context.localNodeId ?? 'standalone'}:runner:${globalThis.crypto.randomUUID()}`;
    const ownsApprovalBroker = context.toolApprovals === undefined;
    const ownsQuestionWaits = context.questionWaits === undefined;
    const runnerContext: WorkflowContext = {
      ...context,
      tools,
      loopRegistry,
      hooks,
      toolSchemas,
      promptPlugins,
      runtimeId,
      toolApprovals: context.toolApprovals ?? new ToolApprovalBroker({ runtimeId }),
      questionWaits: context.questionWaits ?? new QuestionWaitBroker(),
    };
    const target: { [key: string]: unknown } = {
      ...runnerContext,
      runtime,
      scriptPolicy: runnerContext.loopScriptPolicy,
      toolRegistry: tools,
    };
    const dispose = installRuntimePlugins(loopRegistry, target);
    try {
      const runner = loopRegistry.createRunnerForProfile(profile, target);
      if (!runner) throw new Error(`RUNNER_UNAVAILABLE:${workflowHostId(profile)}`);
      yield* runner(input);
    } finally {
      try {
        dispose();
      } finally {
        tools.dispose();
        if (ownsApprovalBroker) runnerContext.toolApprovals?.dispose();
        if (ownsQuestionWaits) runnerContext.questionWaits?.dispose();
        if (hooks instanceof HookRegistry && hooks !== context.hooks) hooks.clearHooks();
        toolSchemas.clear();
        promptPlugins.clear();
      }
    }
  };
}

/**
 * Create a loop runner for a profile with a fresh per-conversation script
 * runtime (state, checkpoints, cancellation, child propagation). Used by the
 * workload execution path where the profile is synthesized from
 * a resource rather than resolved from the definition store.
 */
export async function createAgentLoopScriptRunner(
  context: WorkflowContext,
  profile: AgentDefinition,
  conversationId: string,
): Promise<((input: AgentLoopInput) => AgentLoopGenerator) | null> {
  const cancellation = context.conversationCancellation ??= new Set<string>();
  const scriptState = new Map<string, unknown>();
  return createAgentProfileRunner(
    context,
    profile,
    createScriptRuntime(context, cancellation, scriptState, conversationId),
  );
}

export function createScriptRuntime(
  context: WorkflowContext,
  cancellation: Set<string>,
  scriptState: Map<string, unknown>,
  conversationId: string,
  parentConversationId?: string,
  runId?: string,
  runCancellation?: ReadonlySet<string>,
  checkpointLocks: Map<string, Promise<unknown>> = new Map(),
  checkpointRecords: Map<string, LoopCheckpointRecord> = new Map(),
  onCheckpoint?: (checkpoint: LoopScriptCheckpoint, conversationId: string) => void,
  checkpointFencingEpoch?: number,
  checkpointLeasePrecondition?: () => ControlLeaseIdentity | undefined,
  output?: ScriptMessagePersistence,
): Partial<AgentLoopRuntime> {
  const checkpoints = createScriptCheckpointRuntime({
    conversationId,
    store: context.loopCheckpoints,
    fallbackScope: context.loopCheckpointScope,
    state: scriptState,
    locks: checkpointLocks,
    records: checkpointRecords,
    ...(checkpointFencingEpoch === undefined ? {} : { fencingEpoch: checkpointFencingEpoch }),
    ...(checkpointLeasePrecondition ? { leasePrecondition: checkpointLeasePrecondition } : {}),
    onAccepted: checkpoint => onCheckpoint?.(checkpoint, conversationId),
    output,
  });
  return {
    orchestration: context.orchestration,
    scriptDeployment: context.scriptDeployment,
    allocateChildRunId: output ? () => output.nextChildRunId() : undefined,
    runChildAgent: async function*(input) {
      await ensureConversationDefinition(context, input.conversationId, input.profileId);
      input.signal?.throwIfAborted();
      const childRunId = input.runId ?? output?.nextChildRunId() ?? globalThis.crypto.randomUUID();
      const userMessageId = `${childRunId}:child:${await (context.sha256Hex ?? portableSha256Hex)(domainSeparatedCanonicalJsonBytes('memeloop-child-turn-v1', {
        conversationId: input.conversationId,
        prompt: input.prompt,
      }))}`;
      const persistedUserMessage = await context.storage.getMessageById?.(input.conversationId, userMessageId) ??
        await appendLocalMessageEvent(context, {
          conversationId: input.conversationId,
          message: {
            messageId: userMessageId,
            turnId: userMessageId,
            role: 'user',
            content: input.prompt,
            parts: [{ type: 'text', text: input.prompt }],
          },
        });
      const childInput: AgentLoopInput = {
        conversationId: input.conversationId,
        message: input.prompt,
        persistedUserMessage,
        ...(input.signal ? { signal: input.signal } : {}),
        runId: childRunId,
      };
      const childOutput = createScriptMessagePersistence(context, childInput);
      const childRuntime = createScriptRuntime(
        context,
        cancellation,
        scriptState,
        input.conversationId,
        conversationId,
        runId,
        runCancellation,
        checkpointLocks,
        checkpointRecords,
        onCheckpoint,
        checkpointFencingEpoch,
        checkpointLeasePrecondition,
        childOutput,
      );
      const run = await createProfileRunner(context, input.profileId, childRuntime, input.conversationId);
      if (!run) {
        yield { type: 'message', data: `Child agent profile not found: ${input.profileId}` };
        return;
      }
      try {
        for await (const step of run(childInput)) {
          await childOutput.accept(step);
          yield step;
        }
      } finally {
        await childOutput.flush();
      }
    },
    log: (event, data) => context.logger?.debug?.(event, data),
    emit: step => output?.emit(step),
    signal: {
      get cancelled() {
        return (
          (runId ? runCancellation?.has(runId) === true : false) ||
          cancellation.has(conversationId) ||
          (parentConversationId ? cancellation.has(parentConversationId) : false)
        );
      },
    },
    ...checkpoints,
  };
}

export function resolveWorkflowHost(context: Pick<WorkflowContext, 'loopRegistry'>, profile: AgentDefinition) {
  const registry = context.loopRegistry ?? new LoopRegistryImpl();
  registerBuiltinLoops(registry);
  return registry.getLoop(workflowHostId(profile));
}

/** Inspect the effective workflow without running its turn or installing plugins. */
export async function resolveAgentLoopCapabilities(
  context: Pick<WorkflowContext, 'loopRegistry' | 'agentProfiles' | 'resolveAgentDefinition' | 'storage' | 'loopScriptPolicy'>,
  options: CreateAgentLoopRunnerOptions,
  resolvedProfile?: AgentDefinition,
): Promise<LoopScriptCapabilities> {
  const profile = resolvedProfile ??
    await resolveAgentDefinition(context, options.definitionId, options.conversationId === undefined ? undefined : { conversationId: options.conversationId });
  if (!profile) return {};
  const loop = resolveWorkflowHost(context, profile);
  return await loop?.resolveCapabilities?.({ profile, scriptPolicy: context.loopScriptPolicy }) ?? {};
}

export async function createAgentLoopRunner(
  context: WorkflowContext,
  options: CreateAgentLoopRunnerOptions,
): Promise<((input: AgentLoopInput) => AgentLoopGenerator) | null> {
  const cancellation = context.conversationCancellation ?? new Set<string>();
  context.conversationCancellation ??= cancellation;
  const scriptState = new Map<string, unknown>();
  const conversationId = options.conversationId ?? options.definitionId;
  return createProfileRunner(
    context,
    options.definitionId,
    createScriptRuntime(context, cancellation, scriptState, conversationId),
    conversationId,
  );
}
