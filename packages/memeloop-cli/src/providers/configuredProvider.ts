import {
  assertPortableLlmRequest,
  type ILLMProvider,
  type ModelCatalogModel,
  type PortableLlmRequest,
  type ProviderAccountConfig,
  type ProviderModelRequestDefaults,
} from 'memeloop';
import { createLLMProviderFromAccount, isKnownProviderType } from '@memeloop/ai-sdk';
import { getApiKey } from '../auth/authStore.js';

export interface ResolvedConfiguredModel {
  apiMode: 'chat-completions' | 'responses';
  id: string;
  modelName: string;
  requestDefaults?: Readonly<ProviderModelRequestDefaults>;
  catalogModel?: ModelCatalogModel;
}

export function resolveConfiguredModels(
  account: ProviderAccountConfig,
): ResolvedConfiguredModel[] {
  const catalogModels = new Map(
    (account.catalogProvider?.models ?? []).map(model => [model.id, model]),
  );
  return account.models.map(route => ({
    id: route.modelId,
    modelName: route.wireModelId,
    apiMode: route.apiMode,
    ...(route.requestDefaults === undefined
      ? {}
      : { requestDefaults: route.requestDefaults }),
    ...(catalogModels.get(route.modelId) === undefined
      ? {}
      : { catalogModel: catalogModels.get(route.modelId) }),
  }));
}

function selectModel(
  models: readonly ResolvedConfiguredModel[],
  requested: unknown,
): ResolvedConfiguredModel | undefined {
  if (typeof requested === 'string' && requested.length > 0) {
    return models.find(model => model.id === requested);
  }
  return models[0];
}

/** Apply the exact canonical route without adding host-only defaults. */
export function applyConfiguredModelDefaults(
  account: ProviderAccountConfig,
  request: PortableLlmRequest,
): PortableLlmRequest {
  const selected = selectModel(resolveConfiguredModels(account), request.logicalModelId);
  if (!selected) {
    throw new Error(
      `model '${request.logicalModelId}' is not configured for '${account.providerId}'`,
    );
  }
  const configured: PortableLlmRequest = {
    ...request,
    wireModelId: selected.modelName,
  };
  assertPortableLlmRequest(configured);
  return configured;
}

/**
 * Build one provider facade whose model factory dispatches exact canonical
 * routes. Provider credentials are resolved by opaque secretRef only.
 */
export async function createConfiguredProvider(
  account: ProviderAccountConfig,
  apiKey = account.secretRef === undefined ? undefined : getApiKey(account.secretRef),
): Promise<ILLMProvider> {
  if (account.providerType !== 'openai-compatible' && !isKnownProviderType(account.providerType)) {
    throw new Error(`unknown provider type '${account.providerType}'`);
  }
  if (account.models.length === 0) {
    throw new Error(
      `provider '${account.providerId}' must configure at least one exact model route`,
    );
  }
  return createLLMProviderFromAccount(account, { apiKey });
}
