import { canonicalJsonString } from '../encoding/canonicalJson.js';
import type { LoopRegistry } from '../loopAPI/registry.js';
import type { AgentDefinition } from '../loopAPI/types.js';
import { disabledToolNames, isToolDisabled } from '../tools/toolPolicy.js';
import type { IToolRegistry } from '../types.js';

export const PERSONA_NOT_FOUND = 'PERSONA_NOT_FOUND' as const;
export const PERSONA_TOOL_CAPABILITY_MISSING = 'PERSONA_TOOL_CAPABILITY_MISSING' as const;

export class PersonaNotFoundError extends Error {
  readonly code = PERSONA_NOT_FOUND;

  constructor(readonly profileId: string) {
    super(`Persona is not registered: ${profileId}`);
    this.name = 'PersonaNotFoundError';
  }
}

export class MissingPersonaToolCapabilityError extends Error {
  readonly code = PERSONA_TOOL_CAPABILITY_MISSING;
  readonly missingToolIds: readonly string[];

  constructor(
    readonly profileId: string,
    missingToolIds: readonly string[],
  ) {
    const immutableMissingToolIds = Object.freeze([...missingToolIds]);
    super(
      `Persona ${profileId} requires unavailable tools: ${immutableMissingToolIds.join(', ')}`,
    );
    this.name = 'MissingPersonaToolCapabilityError';
    this.missingToolIds = immutableMissingToolIds;
  }
}

export interface ResolvePersonaCapabilitiesOptions {
  profileId: string;
  loopRegistry: Pick<LoopRegistry, 'getProfile'>;
  toolRegistry: Pick<IToolRegistry, 'hasTool' | 'listTools' | 'getToolCallNames'>;
}

const PERSONA_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 32,
  maxNodes: 16_384,
  maxStringCodeUnits: 65_536,
  maxStringBytes: 65_536,
  maxBytes: 512 * 1_024,
});

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function requiredToolIds(profile: AgentDefinition, tools: ResolvePersonaCapabilitiesOptions['toolRegistry']): string[] {
  const ids = new Set(profile.toolPolicy?.allowedTools);
  const disabled = disabledToolNames(profile.toolPolicy, tools);
  return [...ids].filter(id => !isToolDisabled(disabled, id)).sort(compareCodeUnits);
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return Object.freeze(value);
}

function snapshotPersona(profile: AgentDefinition): AgentDefinition {
  return deepFreeze(
    JSON.parse(canonicalJsonString(profile, PERSONA_SNAPSHOT_LIMITS)) as AgentDefinition,
  );
}

/**
 * Resolve a registered profile only after its exact runtime tool capabilities exist.
 *
 * Return a detached, deeply immutable profile snapshot after resolving every
 * declared tool.
 */
export function resolvePersonaCapabilities(
  options: ResolvePersonaCapabilitiesOptions,
): Readonly<AgentDefinition> {
  const registeredProfile = options.loopRegistry.getProfile(options.profileId);
  if (!registeredProfile) throw new PersonaNotFoundError(options.profileId);
  // LoopRegistry is a host port, not necessarily the built-in implementation.
  // Canonicalize before inspecting capabilities so third-party registries cannot
  // smuggle accessors, exotic prototypes, cycles, or unbounded profile data.
  const profile = snapshotPersona(registeredProfile);

  const listedTools = new Set(options.toolRegistry.listTools());
  const hasTool = options.toolRegistry.hasTool
    ? (toolId: string): boolean => options.toolRegistry.hasTool?.(toolId) === true
    : (toolId: string): boolean => listedTools.has(toolId);
  const missingToolIds = requiredToolIds(profile, options.toolRegistry).filter(toolId => !hasTool(toolId));
  if (missingToolIds.length > 0) {
    throw new MissingPersonaToolCapabilityError(profile.id, missingToolIds);
  }

  return profile;
}
