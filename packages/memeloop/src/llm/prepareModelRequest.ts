import { type AgentDefinition, type AgentModelConfig, assertAgentModelConfig, resolveAgentModelConfig, sameModelSelection } from '../agent/types.js';
import { canonicalJsonString } from '../encoding/canonicalJson.js';
import type { ModelCatalogModel } from '../modelCatalog/types.js';
import type { WorkflowContext, ILLMProvider } from '../types.js';
import {
  PROVIDER_OPTION_JSON_LIMITS,
  type ProviderApiMode,
  type ProviderModelLimits,
  type ProviderModelRequestDefaults,
  type ProviderRegistryResolver,
} from './providerRegistry.js';
import {
  assertPortableLlmRequest,
  type PortableLlmMessage,
  type PortableLlmRequest,
  type PortableLlmStructuredOutput,
  type PortableLlmToolChoice,
  type PortableLlmToolDefinition,
} from './request.js';

export interface ResolvedAgentModelRoute {
  ownerPeerId?: string;
  /** The credential check belongs to the remote host, not this execution host. */
  remote?: boolean;
  /** Private conversation routes are unusable until admission supplies a durable run identity. */
  bindRun?: (run: { conversationId: string; runId: string; requestPeerId: string }) => ILLMProvider;
  catalogModel?: ModelCatalogModel;
  provider: ILLMProvider;
  providerId: string;
  modelId: string;
  wireModelId: string;
  apiMode: ProviderApiMode;
  limit?: ProviderModelLimits;
  /** Exact route defaults retained for provider-specific request options. */
  requestDefaults?: Readonly<ProviderModelRequestDefaults>;
  parameters: Readonly<NonNullable<AgentModelConfig['parameters']>>;
}

export interface PrepareModelRequestOptions {
  route: ResolvedAgentModelRoute;
  messages: PortableLlmMessage[];
  conversationId?: string;
  stream?: boolean;
  tools?: PortableLlmToolDefinition[];
  toolChoice?: PortableLlmToolChoice;
  output?: PortableLlmStructuredOutput;
  providerOptions?: PortableLlmRequest['providerOptions'];
  signal?: AbortSignal;
}

export interface PreparedModelRequest {
  route: ResolvedAgentModelRoute;
  request: PortableLlmRequest;
}

export async function resolveExecutionModelRoute(
  context: WorkflowContext,
  definition: Pick<AgentDefinition, 'modelConfig'>,
  conversationId?: string,
): Promise<ResolvedAgentModelRoute> {
  // Explicit peer selections must work even when the executor has no local accounts.
  const bindings = !definition.modelConfig && context.resolveModelBindings ? await context.resolveModelBindings(conversationId) : undefined;
  const modelConfig = resolveAgentModelConfig({ definition, hostDefault: (bindings ?? context).defaultModelConfig });
  if (modelConfig.ownerPeerId !== undefined) {
    const peerRoute = await context.resolvePeerModelRoute?.(modelConfig, conversationId);
    if (peerRoute) {
      if (!sameModelSelection(modelConfig, peerRoute) || !peerRoute.remote) throw new Error('peer_model_route_mismatch');
      return peerRoute;
    }
    if ((!context.resolvePeerModelRoute || context.localNodeId !== undefined) && modelConfig.ownerPeerId !== context.localNodeId) {
      throw new Error('peer_model_route_unavailable');
    }
  }
  const { modelProviderRegistry } = bindings ?? (context.resolveModelBindings ? await context.resolveModelBindings(conversationId, modelConfig) : context);
  if (!modelProviderRegistry) throw new Error('model provider registry is not configured');
  return resolveAgentModelRoute(modelProviderRegistry, modelConfig);
}

export function resolveAgentModelRoute(
  registry: ProviderRegistryResolver,
  modelConfig: AgentModelConfig,
): ResolvedAgentModelRoute {
  assertAgentModelConfig(modelConfig);
  const resolved = registry.resolve(modelConfig.providerId, modelConfig.modelId);
  const requestDefaults = resolved.requestDefaults;
  const parameters = Object.freeze({
    ...(requestDefaults?.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: requestDefaults.maxOutputTokens }),
    ...(requestDefaults?.temperature === undefined
      ? {}
      : { temperature: requestDefaults.temperature }),
    ...(requestDefaults?.topP === undefined ? {} : { topP: requestDefaults.topP }),
    ...(requestDefaults?.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: requestDefaults.reasoningEffort }),
    ...(modelConfig.parameters?.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: modelConfig.parameters.maxOutputTokens }),
    ...(modelConfig.parameters?.temperature === undefined
      ? {}
      : { temperature: modelConfig.parameters.temperature }),
    ...(modelConfig.parameters?.topP === undefined
      ? {}
      : { topP: modelConfig.parameters.topP }),
    ...(modelConfig.parameters?.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: modelConfig.parameters.reasoningEffort }),
  });
  return Object.freeze({
    ...resolved,
    ...(modelConfig.ownerPeerId === undefined ? {} : { ownerPeerId: modelConfig.ownerPeerId }),
    ...(requestDefaults === undefined ? {} : { requestDefaults }),
    parameters,
  });
}

/** Single bounded projection used by execution, prompt preview, and summarization. */
export function prepareModelRequest(options: PrepareModelRequestOptions): PreparedModelRequest {
  const parameters = mergeRouteParameters(options.route);
  const request: PortableLlmRequest = {
    providerId: options.route.providerId,
    logicalModelId: options.route.modelId,
    wireModelId: options.route.wireModelId,
    apiMode: options.route.apiMode,
    messages: options.messages,
    ...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }),
    ...(options.stream === undefined ? {} : { stream: options.stream }),
    ...(parameters.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: parameters.maxOutputTokens }),
    ...(parameters.temperature === undefined ? {} : { temperature: parameters.temperature }),
    ...(parameters.topP === undefined ? {} : { topP: parameters.topP }),
    ...(parameters.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: parameters.reasoningEffort }),
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    ...(options.toolChoice === undefined ? {} : { toolChoice: options.toolChoice }),
    ...(options.output === undefined ? {} : { output: options.output }),
    ...(options.providerOptions === undefined
      ? {}
      : { providerOptions: options.providerOptions }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  return {
    route: options.route,
    request: applyProviderModelRouteDefaults(options.route, request),
  };
}

/**
 * Apply one canonical route's request defaults to a portable request.
 * Explicit request fields win; provider options merge by namespace and key,
 * with call-scoped values winning over route defaults.
 */
export function applyProviderModelRouteDefaults(
  route: Pick<ResolvedAgentModelRoute, 'requestDefaults'>,
  request: PortableLlmRequest,
): PortableLlmRequest {
  assertPortableLlmRequest(request);
  const defaults = route.requestDefaults;
  if (defaults === undefined && request.providerOptions === undefined) return { ...request };
  const providerOptions = mergeProviderOptions(
    defaults?.providerOptions,
    request.providerOptions,
  );
  const applied: PortableLlmRequest = {
    ...request,
    ...(request.maxOutputTokens === undefined && defaults?.maxOutputTokens !== undefined
      ? { maxOutputTokens: defaults.maxOutputTokens }
      : {}),
    ...(request.temperature === undefined && defaults?.temperature !== undefined
      ? { temperature: defaults.temperature }
      : {}),
    ...(request.topP === undefined && defaults?.topP !== undefined
      ? { topP: defaults.topP }
      : {}),
    ...(request.reasoningEffort === undefined && defaults?.reasoningEffort !== undefined
      ? { reasoningEffort: defaults.reasoningEffort }
      : {}),
    ...(request.providerOptions === undefined && providerOptions === undefined
      ? {}
      : providerOptions === undefined
      ? {}
      : { providerOptions }),
  };
  assertPortableLlmRequest(applied);
  return applied;
}

function mergeRouteParameters(
  route: ResolvedAgentModelRoute,
): Readonly<NonNullable<AgentModelConfig['parameters']>> {
  const defaults = route.requestDefaults;
  return Object.freeze({
    ...(defaults?.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: defaults.maxOutputTokens }),
    ...(defaults?.temperature === undefined ? {} : { temperature: defaults.temperature }),
    ...(defaults?.topP === undefined ? {} : { topP: defaults.topP }),
    ...(defaults?.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: defaults.reasoningEffort }),
    ...route.parameters,
  });
}

/** Merge provider-specific defaults by provider and then by option key. */
function mergeProviderOptions(
  defaults: ProviderModelRequestDefaults['providerOptions'],
  overrides: PortableLlmRequest['providerOptions'],
): PortableLlmRequest['providerOptions'] {
  if (defaults === undefined && overrides === undefined) return undefined;
  const providers = new Set<string>([
    ...(defaults === undefined ? [] : Object.keys(defaults)),
    ...(overrides === undefined ? [] : Object.keys(overrides)),
  ]);
  const merged: NonNullable<PortableLlmRequest['providerOptions']> = {};
  for (const provider of providers) {
    const defaultOptions = defaults?.[provider];
    const overrideOptions = overrides?.[provider];
    if (defaultOptions === undefined && overrideOptions === undefined) continue;
    merged[provider] = {
      ...(defaultOptions === undefined ? {} : defaultOptions),
      ...(overrideOptions === undefined ? {} : overrideOptions),
    };
  }
  const detached: unknown = JSON.parse(canonicalJsonString(merged, PROVIDER_OPTION_JSON_LIMITS));
  return detached as PortableLlmRequest['providerOptions'];
}
