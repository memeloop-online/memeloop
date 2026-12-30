import type { ILLMProvider } from '../types.js';
import { assertPortableLlmRequest, type PortableLlmRequest } from './request.js';
import { assertPortableLlmStreamPart, type PortableLlmStreamPart } from './response.js';

/** The host owns authentication, wire format, and streaming protocol. */
export interface FetchLLMProviderConfig {
  name: string;
  modelId?: string;
  fetch?: typeof globalThis.fetch;
  encode(request: PortableLlmRequest): Request | Promise<Request>;
  decode(response: Response, request: PortableLlmRequest): ReturnType<ILLMProvider['chat']>;
}

async function* checkedStream(parts: AsyncIterable<PortableLlmStreamPart>) {
  for await (const part of parts) {
    assertPortableLlmStreamPart(part);
    yield part;
  }
}

export function createFetchLLMProvider(config: FetchLLMProviderConfig): ILLMProvider {
  return {
    name: config.name,
    modelId: config.modelId,
    async chat(request) {
      assertPortableLlmRequest(request);
      if (request.providerId !== config.name) {
        throw new Error(`provider '${config.name}' cannot handle '${request.providerId}'`);
      }
      const encoded = await config.encode(request);
      const send = config.fetch ?? globalThis.fetch.bind(globalThis);
      const response = await send(encoded, request.signal ? { signal: request.signal } : undefined);
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw Object.assign(new Error('LLM HTTP ' + String(response.status)), { statusCode: response.status });
      }
      const result = await config.decode(response, request);
      if (typeof result === 'string') return result;
      if (result && Symbol.asyncIterator in result) return checkedStream(result);
      assertPortableLlmStreamPart(result);
      return result;
    },
  };
}
