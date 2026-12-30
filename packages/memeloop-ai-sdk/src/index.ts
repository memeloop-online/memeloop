/**
 * Pre-built, config-driven LLM providers.
 *
 * Exposes every major @ai-sdk/* provider through a single entry point so hosts
 * can switch providers by changing a string in user config — no need to install
 * AI SDK packages individually.
 *
 * Hosts persist a canonical `ProviderAccountConfig` and one exact
 * `ProviderModelRoute` per model. `createLLMProviderFromAccount` and
 * `createLLMProviderFromAccountRoute` are the only config-driven factories;
 * credentials remain runtime arguments and route `apiMode` selects the exact
 * upstream wire API.
 */

import type { LanguageModel } from 'ai';

import {
  applyProviderModelRouteDefaults,
  assertPortableLlmRequest,
  type ILLMProvider,
  normalizeProviderAccountConfig,
  type ProviderAccountConfig,
  type ProviderModelRoute,
} from 'memeloop/llm-providers';
import { createAiSdkProvider } from './provider.js';

// ─── Provider ids ──────────────────────────────────────────────────────

const providerTypes = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'groq',
  'mistral',
  'cohere',
  'xai',
  'togetherai',
  'perplexity',
  'azure',
  'google-vertex',
  'ollama',
] as const;
export type LLMProviderId = typeof providerTypes[number];
const knownProviderTypes: ReadonlySet<string> = new Set(providerTypes);

export function isKnownProviderType(providerType: string): providerType is LLMProviderId {
  return knownProviderTypes.has(providerType);
}

// ─── Unified factory ───────────────────────────────────────────────────

/**
 * Dynamic loader for AI SDK provider factories.
 *
 * Each provider is imported on demand so that hosts only load the SDK packages
 * they actually use. This avoids eagerly loading Node-only providers in hosts
 * that bundle or externalize this entry for multiple runtimes.
 */
async function loadProviderFactory(
  provider: LLMProviderId,
  apiMode: ProviderModelRoute['apiMode'],
  apiKey?: string,
  baseUrl?: string,
): Promise<(modelId: string) => LanguageModel> {
  switch (provider) {
    case 'openai': {
      const { createOpenAI } = await import('@ai-sdk/openai');
      const sdk = createOpenAI({ apiKey, baseURL: baseUrl });
      // Select the exact upstream API declared by this model route.
      return (modelId) => apiMode === 'responses' ? sdk.responses(modelId) : sdk.chat(modelId);
    }
    case 'anthropic': {
      const { createAnthropic } = await import('@ai-sdk/anthropic');
      const sdk = createAnthropic({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'google': {
      const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
      const sdk = createGoogleGenerativeAI({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'deepseek': {
      const { createDeepSeek } = await import('@ai-sdk/deepseek');
      const sdk = createDeepSeek({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'groq': {
      const { createGroq } = await import('@ai-sdk/groq');
      const sdk = createGroq({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'mistral': {
      const { createMistral } = await import('@ai-sdk/mistral');
      const sdk = createMistral({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'cohere': {
      const { createCohere } = await import('@ai-sdk/cohere');
      const sdk = createCohere({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'xai': {
      const { createXai } = await import('@ai-sdk/xai');
      const sdk = createXai({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'togetherai': {
      const { createTogetherAI } = await import('@ai-sdk/togetherai');
      const sdk = createTogetherAI({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'perplexity': {
      const { createPerplexity } = await import('@ai-sdk/perplexity');
      const sdk = createPerplexity({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'azure': {
      const { createAzure } = await import('@ai-sdk/azure');
      const sdk = createAzure({ apiKey, baseURL: baseUrl });
      return (modelId) => apiMode === 'responses' ? sdk.responses(modelId) : sdk.chat(modelId);
    }
    case 'google-vertex': {
      const { createVertex } = await import('@ai-sdk/google-vertex');
      const sdk = createVertex({ apiKey, baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    case 'ollama': {
      const { createOllama } = await import('ollama-ai-provider-v2');
      const sdk = createOllama({ baseURL: baseUrl });
      return (modelId) => sdk(modelId);
    }
    default: {
      const exhaustive: never = provider;
      throw new Error(`Unsupported provider: ${String(exhaustive)}`);
    }
  }
}

export interface LLMProviderAccountRouteInput {
  /** Persisted, credential-free account configuration. */
  account: ProviderAccountConfig;
  /** One exact route declared by `account.models`. */
  route: ProviderModelRoute;
  /** Runtime-only credential resolved by the host's secret store. */
  apiKey?: string;
}

export interface LLMProviderAccountCredentialOptions {
  /** Explicit runtime credential. Takes precedence over `resolveSecret`. */
  apiKey?: string;
  /** Resolve the account's opaque `secretRef` without persisting the result. */
  resolveSecret?: (
    secretReference: string,
  ) => string | undefined | Promise<string | undefined>;
}

/**
 * Construct a provider facade for every exact route in one canonical account.
 * Each route owns a cached SDK adapter, so accounts may safely mix Chat
 * Completions and Responses models behind one logical provider id.
 */
export async function createLLMProviderFromAccount(
  accountInput: ProviderAccountConfig,
  credentials: LLMProviderAccountCredentialOptions = {},
): Promise<ILLMProvider> {
  const account = normalizeProviderAccountConfig(accountInput);
  if (account.enabled === false) {
    throw new Error(`provider account '${account.providerId}' is disabled`);
  }
  if (account.models.length === 0) {
    throw new Error(`provider account '${account.providerId}' must declare at least one model route`);
  }
  assertCompatibleBaseUrl(account);
  if (credentials.apiKey !== undefined && typeof credentials.apiKey !== 'string') {
    throw new TypeError('apiKey must be a string when provided');
  }
  if (
    credentials.resolveSecret !== undefined &&
    typeof credentials.resolveSecret !== 'function'
  ) {
    throw new TypeError('resolveSecret must be a function when provided');
  }
  const apiKey = credentials.apiKey ?? (
    account.secretRef === undefined || credentials.resolveSecret === undefined
      ? undefined
      : await credentials.resolveSecret(account.secretRef)
  );
  if (apiKey !== undefined && typeof apiKey !== 'string') {
    throw new TypeError('resolved API key must be a string when provided');
  }

  const routeProviders = new Map<string, ReturnType<typeof createAiSdkProvider>>();
  await Promise.all(account.models.map(async route => {
    routeProviders.set(
      route.modelId,
      await bindAccountRoute(account, route, apiKey),
    );
  }));

  const defaultRoute = account.models[0];
  return {
    name: account.providerId,
    modelId: defaultRoute.modelId,
    model(modelId?: string) {
      const logicalModelId = modelId ?? defaultRoute.modelId;
      const provider = routeProviders.get(logicalModelId);
      const modelFactory = provider?.model;
      if (typeof modelFactory !== 'function') {
        throw new Error(
          `model '${logicalModelId}' is not configured for '${account.providerId}'`,
        );
      }
      return modelFactory();
    },
    chat(request: unknown) {
      assertPortableLlmRequest(request);
      if (request.providerId !== account.providerId) {
        throw new Error(
          `provider '${account.providerId}' cannot handle '${request.providerId}'`,
        );
      }
      const provider = routeProviders.get(request.logicalModelId);
      if (!provider) {
        throw new Error(
          `request route does not match configured model '${account.providerId}/${request.logicalModelId}'`,
        );
      }
      // The bound provider validates the wire route and applies its defaults once.
      return provider.chat(request);
    },
  };
}

/**
 * Construct one Node-only provider adapter for one canonical account route.
 *
 * The returned provider retains the logical `route.modelId` for scheduling and
 * audit records, while the SDK only receives `route.wireModelId`. Credentials
 * are runtime arguments and are never copied into the normalized account.
 */
export async function createLLMProviderFromAccountRoute(
  input: LLMProviderAccountRouteInput,
): Promise<ILLMProvider> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('provider account route input must be an object');
  }
  if (input.apiKey !== undefined && typeof input.apiKey !== 'string') {
    throw new TypeError('apiKey must be a string when provided');
  }

  const account = normalizeProviderAccountConfig(input.account);
  if (account.enabled === false) {
    throw new Error(`provider account '${account.providerId}' is disabled`);
  }
  assertCompatibleBaseUrl(account);
  // Normalize the route independently so accessors, exotic prototypes, extra
  // fields, and malformed values cannot be compared against trusted account
  // data. Reusing the canonical account validator keeps both schemas exact.
  const requestedRoute = normalizeProviderAccountConfig({
    providerId: account.providerId,
    providerType: account.providerType,
    models: [input.route],
  }).models[0];
  const route = account.models.find(candidate =>
    candidate.modelId === requestedRoute.modelId &&
    candidate.wireModelId === requestedRoute.wireModelId &&
    candidate.apiMode === requestedRoute.apiMode
  );
  if (route === undefined) {
    throw new Error(
      `model route '${requestedRoute.modelId}' is not an exact member of provider account '${account.providerId}'`,
    );
  }

  return bindAccountRoute(account, route, input.apiKey);
}

async function bindAccountRoute(
  account: ProviderAccountConfig,
  route: ProviderModelRoute,
  apiKey?: string,
): Promise<ReturnType<typeof createAiSdkProvider>> {
  const createModel = await createAccountRouteModelFactory({ account, route, apiKey });
  const delegate = createAiSdkProvider({
    name: account.providerId,
    modelId: route.modelId,
    apiMode: route.apiMode,
    compatibleChat: !isKnownProviderType(account.providerType) && route.apiMode === 'chat-completions',
    // This adapter owns exactly one route. Never let a caller substitute a
    // second wire model through the generic ILLMProvider model hook.
    createModel: () => createModel(route.wireModelId),
  });

  return {
    ...delegate,
    chat(request: unknown) {
      assertPortableLlmRequest(request);
      if (
        request.providerId !== account.providerId ||
        request.logicalModelId !== route.modelId ||
        request.wireModelId !== route.wireModelId ||
        request.apiMode !== route.apiMode
      ) {
        throw new Error(
          `request route does not match configured model '${account.providerId}/${route.modelId}'`,
        );
      }
      return delegate.chat(applyProviderModelRouteDefaults(route, request));
    },
  };
}

function assertCompatibleBaseUrl(account: Readonly<ProviderAccountConfig>): void {
  if (
    !isKnownProviderType(account.providerType) &&
    account.baseUrl === undefined
  ) {
    throw new Error(
      `OpenAI-compatible provider account '${account.providerId}' requires an explicit baseUrl`,
    );
  }
}

async function createAccountRouteModelFactory(input: {
  account: Readonly<ProviderAccountConfig>;
  route: Readonly<ProviderModelRoute>;
  apiKey?: string;
}): Promise<(wireModelId: string) => LanguageModel> {
  const { account, apiKey, route } = input;
  if (isKnownProviderType(account.providerType)) {
    return loadProviderFactory(account.providerType, route.apiMode, apiKey, account.baseUrl);
  }

  const baseUrl = account.baseUrl;
  if (baseUrl === undefined) {
    throw new Error(
      `OpenAI-compatible provider account '${account.providerId}' requires an explicit baseUrl`,
    );
  }

  // The generic compatible SDK currently implements Chat Completions only.
  // For a declared Responses route, use the OpenAI SDK's compatible baseURL
  // support so the selected wire protocol remains exact.
  if (route.apiMode === 'responses') {
    const { createOpenAI } = await import('@ai-sdk/openai');
    const sdk = createOpenAI({
      apiKey,
      baseURL: baseUrl,
    });
    return wireModelId => sdk.responses(wireModelId);
  }

  const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
  const sdk = createOpenAICompatible({
    name: account.providerId,
    baseURL: baseUrl,
    apiKey,
  });
  return wireModelId => sdk(wireModelId);
}
