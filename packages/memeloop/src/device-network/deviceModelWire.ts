import { decodeBase64, encodeBase64 } from '../encoding/base64.js';
import { normalizeProviderAccountConfig, type ProviderAccountConfig } from '../llm/providerAccount.js';
import { assertPortableLlmRequest, PORTABLE_LLM_REQUEST_LIMITS, type PortableLlmRequest, resolveConversationCacheKey } from '../llm/request.js';

/** Reserved private routes are never advertised, even by an incorrectly configured host. */
export function isConversationModelProviderId(id: unknown): id is string {
  return typeof id === 'string' && /^wiki-local-[a-f0-9]{64}$/u.test(id);
}

/** Project on both ends. A model account is not a transport DTO: even catalog
 * metadata can include endpoint URLs, environment names and package names. */
export function publicModelAccounts(input: readonly unknown[]): readonly ProviderAccountConfig[] {
  if (input.length > 512) throw new Error('invalid_model_directory');
  const accounts: ProviderAccountConfig[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (item && typeof item === 'object' && ('ownerPeerId' in item || ('providerId' in item && isConversationModelProviderId(item.providerId)))) continue;
    const { providerId, providerType, enabled, models, catalogProvider } = normalizeProviderAccountConfig(item);
    if (!models.length || enabled === false || isConversationModelProviderId(providerId)) continue;
    if (seen.has(providerId)) throw new Error('duplicate_model_provider');
    seen.add(providerId);
    const ids = new Set(models.flatMap(model => [model.modelId, model.wireModelId]));
    accounts.push({
      providerId,
      providerType,
      models: models.map(({ modelId, wireModelId, apiMode, limit, requestDefaults }) => {
        const { providerOptions: _private, ...defaults } = requestDefaults ?? {};
        return { modelId, wireModelId, apiMode, ...(limit && { limit }), ...(Object.keys(defaults).length && { requestDefaults: defaults }) };
      }),
      ...(catalogProvider && {
        catalogProvider: {
          id: catalogProvider.id,
          name: catalogProvider.name,
          env: [],
          ...(catalogProvider.parameterDefaults && { parameterDefaults: catalogProvider.parameterDefaults }),
          models: catalogProvider.models.filter(model => ids.has(model.id)),
        },
      }),
    });
  }
  return accounts;
}

/** Convert only file/image payloads. Tool arguments and output are arbitrary
 * JSON and may themselves contain objects shaped like binary data. */
function projectMedia(value: unknown, encode: boolean): unknown {
  if (!Array.isArray(value) || value.length > PORTABLE_LLM_REQUEST_LIMITS.messages) throw new Error('invalid_messages');
  return value.map((message: unknown) => {
    if (!message || typeof message !== 'object' || !('content' in message) || !Array.isArray(message.content)) return message;
    if (message.content.length > PORTABLE_LLM_REQUEST_LIMITS.contentParts) throw new Error('invalid_message');
    const content = message.content.map((part: unknown) => {
      if (!part || typeof part !== 'object' || !('type' in part) || (part.type !== 'file' && part.type !== 'image')) return part;
      if (!('data' in part) || !part.data || typeof part.data !== 'object' || !('type' in part.data)) throw new Error('invalid_media');
      const data = part.data;
      if (data.type === 'text') return part;
      // Never dereference a peer-supplied URL or a provider-local object ID
      // using the owner's network or credentials.
      if (data.type !== 'bytes' || !('bytes' in data) || Object.keys(data).length !== 2) throw new Error('unsupported_remote_media');
      let bytes: string | Uint8Array;
      if (encode && data.bytes instanceof Uint8Array) bytes = encodeBase64(data.bytes);
      else if (!encode && typeof data.bytes === 'string') bytes = decodeBase64(data.bytes, { maxBytes: PORTABLE_LLM_REQUEST_LIMITS.fileBytes });
      else throw new Error('invalid_media');
      return { ...part, data: { type: 'bytes', bytes } };
    });
    return { ...message, content };
  });
}

export function encodeModelRequest(request: PortableLlmRequest): unknown {
  assertPortableLlmRequest(request);
  const { signal: _signal, conversationId, conversationCacheKey, providerOptions: _private, ...publicRequest } = request;
  if (conversationCacheKey !== undefined) throw new Error('invalid_model_request');
  const cacheKey = resolveConversationCacheKey({ conversationId });
  return { ...publicRequest, ...(cacheKey === undefined ? {} : { cacheKey }), messages: projectMedia(request.messages, true) };
}

export function decodeModelRequest(value: unknown): PortableLlmRequest {
  if (
    !value || typeof value !== 'object' || !('messages' in value) ||
    'providerOptions' in value || 'signal' in value || 'conversationId' in value || 'conversationCacheKey' in value
  ) throw new Error('invalid_model_request');
  const { cacheKey, ...fields } = value as { messages: unknown; cacheKey?: unknown };
  const request = { ...fields, ...(cacheKey === undefined ? {} : { conversationCacheKey: cacheKey }), messages: projectMedia(fields.messages, false) };
  assertPortableLlmRequest(request);
  return request;
}
