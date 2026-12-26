import { isProviderId } from '../llm/providerRegistry.js';
import { type AgentReasoningEffort, isReasoningEffort } from '../llm/reasoningEffort.js';
import type { Persona } from '../loopAPI/persona.js';
import type { PromptSource } from '../promptUtilities/types.js';

export interface AgentModelParameters {
  temperature?: number;
  maxOutputTokens?: number;
  topP?: number;
  reasoningEffort?: AgentReasoningEffort;
}

export { type AgentReasoningEffort, reasoningEfforts } from '../llm/reasoningEffort.js';

/** The only model-selection shape accepted by definitions, instances, profiles, and hosts. */
export interface AgentModelConfig {
  /** Credential owner. Legacy selections without an owner use the execution host. */
  ownerPeerId?: string;
  providerId: string;
  modelId: string;
  parameters?: AgentModelParameters;
}

/** Compare routing identity only: editing generation parameters must not switch accounts. */
export function sameModelSelection(a?: AgentModelConfig, b?: AgentModelConfig): boolean {
  return a === b || (a !== undefined && b !== undefined &&
    a.ownerPeerId === b.ownerPeerId && a.providerId === b.providerId && a.modelId === b.modelId);
}

function copyModelSelection(selection: AgentModelConfig): AgentModelConfig {
  return {
    ...(selection.ownerPeerId === undefined ? {} : { ownerPeerId: selection.ownerPeerId }),
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.parameters === undefined ? {} : { parameters: { ...selection.parameters } }),
  };
}

/** Canonical model routes used by agent hosts and auxiliary AI capabilities. */
export interface ModelAssignments {
  default?: AgentModelConfig;
  embedding?: AgentModelConfig;
  speech?: AgentModelConfig;
  imageGeneration?: AgentModelConfig;
  transcriptions?: AgentModelConfig;
  free?: AgentModelConfig;
}

const MODEL_ASSIGNMENT_KEYS = [
  'default',
  'embedding',
  'speech',
  'imageGeneration',
  'transcriptions',
  'free',
] as const satisfies readonly (keyof ModelAssignments)[];

export function assertModelAssignments(value: unknown): asserts value is ModelAssignments {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('invalid model assignments');
  }
  const assignments = value as Record<string, unknown>;
  if (Object.keys(assignments).some(key => !MODEL_ASSIGNMENT_KEYS.includes(key as keyof ModelAssignments))) {
    throw new TypeError('invalid model assignment fields');
  }
  for (const key of MODEL_ASSIGNMENT_KEYS) {
    if (assignments[key] !== undefined) assertAgentModelConfig(assignments[key]);
  }
}

/** Validate and detach the portable assignment graph at a host boundary. */
export function normalizeModelAssignments(value: unknown): ModelAssignments {
  assertModelAssignments(value);
  const normalized: ModelAssignments = {};
  for (const key of MODEL_ASSIGNMENT_KEYS) {
    const selection = value[key];
    if (selection === undefined) continue;
    normalized[key] = copyModelSelection(selection);
  }
  return normalized;
}

export interface AgentHeartbeatConfig {
  enabled: boolean;
  intervalSeconds: number;
  message: string;
  activeHoursStart?: string;
  activeHoursEnd?: string;
}

export interface WorkflowExtension {
  id: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

/** A Persona with local execution bindings. Hosts store the same contribution tree that MJS consumes. */
export interface AgentDefinition extends Persona, PromptSource {
  extensions?: WorkflowExtension[];
  permissions?: {
    default?: 'allow' | 'ask' | 'deny';
    rules?: Array<{ pattern: string; action: 'allow' | 'ask' | 'deny' }>;
    perAgent?: Record<string, { default?: string; rules?: Array<{ pattern: string; action: string }> }>;
  };
  schema?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  modelConfig?: AgentModelConfig;
  // JSON Schema object; kept as unknown to avoid tight coupling
  promptSchema?: unknown;
  /** Host-specific avatar or icon URL. */
  avatarUrl?: string;
  /** Periodic auto-wake configuration. */
  heartbeat?: AgentHeartbeatConfig;
}

export interface AgentInstanceMeta {
  instanceId: string;
  definitionId: string;
  nodeId: string;
  conversationId: string;
  createdAt: number;
  updatedAt: number;
  // Only store fields that differ from the base definition
  definitionDelta?: Partial<AgentDefinition>;
}

export function resolveAgentModelConfig(options: {
  definition: Pick<AgentDefinition, 'modelConfig'>;
  instanceDelta?: Pick<Partial<AgentDefinition>, 'modelConfig'>;
  hostDefault?: AgentModelConfig;
}): AgentModelConfig {
  const selected = options.instanceDelta?.modelConfig ??
    options.definition.modelConfig ?? options.hostDefault;
  if (!selected) throw new Error('agent model selection is not configured');
  assertAgentModelConfig(selected);
  return copyModelSelection(selected);
}

export function assertAgentModelConfig(value: unknown): asserts value is AgentModelConfig {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('invalid agent modelConfig');
  }
  const config = value as Record<string, unknown>;
  if (Object.keys(config).some(key => !['ownerPeerId', 'providerId', 'modelId', 'parameters'].includes(key))) {
    throw new TypeError('invalid agent modelConfig fields');
  }
  if (config.ownerPeerId !== undefined && !isModelIdentifier(config.ownerPeerId, false)) {
    throw new TypeError('invalid agent modelConfig ownerPeerId');
  }
  if (!isProviderId(config.providerId) || !isModelIdentifier(config.modelId, true)) {
    throw new TypeError('invalid agent modelConfig providerId/modelId');
  }
  if (config.parameters !== undefined) assertAgentModelParameters(config.parameters);
}

function assertAgentModelParameters(value: unknown): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('invalid agent model parameters');
  }
  const parameters = value as Record<string, unknown>;
  if (Object.keys(parameters).some(key => !['temperature', 'maxOutputTokens', 'topP', 'reasoningEffort'].includes(key))) {
    throw new TypeError('invalid agent model parameter fields');
  }
  if (
    parameters.temperature !== undefined &&
    (typeof parameters.temperature !== 'number' || !Number.isFinite(parameters.temperature) ||
      parameters.temperature < 0 || parameters.temperature > 2)
  ) throw new TypeError('invalid agent model temperature');
  if (
    parameters.maxOutputTokens !== undefined &&
    (typeof parameters.maxOutputTokens !== 'number' ||
      !Number.isSafeInteger(parameters.maxOutputTokens) || parameters.maxOutputTokens < 1 ||
      parameters.maxOutputTokens > 1_000_000)
  ) throw new TypeError('invalid agent model maxOutputTokens');
  if (
    parameters.topP !== undefined &&
    (typeof parameters.topP !== 'number' || !Number.isFinite(parameters.topP) ||
      parameters.topP < 0 || parameters.topP > 1)
  ) throw new TypeError('invalid agent model topP');
  if (parameters.reasoningEffort !== undefined && !isReasoningEffort(parameters.reasoningEffort)) throw new TypeError('invalid agent model reasoningEffort');
}

function isModelIdentifier(value: unknown, allowSlash: boolean): value is string {
  if (typeof value !== 'string' || value.length === 0 || new TextEncoder().encode(value).byteLength > 512) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f || !allowSlash && value[index] === '/') return false;
  }
  return true;
}
