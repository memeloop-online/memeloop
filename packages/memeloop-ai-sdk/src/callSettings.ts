import type { JSONValue } from 'ai';
import {
  type AgentReasoningEffort,
  type PortableLlmRequest,
  resolveConversationCacheKey,
} from 'memeloop/llm-providers';

function openAIOptions(body: PortableLlmRequest, raw: boolean) {
  let options = body.providerOptions;
  // The compatible SDK maps reasoningEffort itself and forwards prompt_cache_key verbatim.
  const account = raw ? body.providerId.split('.')[0].trim() : 'openai';
  const namespace = account.replace(/[_-]([a-z])/g, match => match[1].toUpperCase());
  if (account !== namespace && options?.[account]) {
    const { [account]: legacy, ...other } = options;
    options = { ...other, [namespace]: { ...legacy, ...other[namespace] } };
  }
  const field = raw ? 'prompt_cache_key' : 'promptCacheKey';
  const existing = options?.[namespace];
  const key = existing?.[field] ?? resolveConversationCacheKey(body);
  const effort = body.reasoningEffort;
  if (key === undefined && !effort) return options;
  // The SDK infers reasoning from unprefixed OpenAI model IDs only.
  return {
    ...options,
    [namespace]: {
      ...existing,
      ...(key !== undefined && { [field]: key }),
      ...(effort && { reasoningEffort: effort, ...(!raw && { forceReasoning: true }) }),
    },
  };
}

export function resolveAiSdkCallSettings(body: PortableLlmRequest, provider?: string, compatibleChat?: boolean): {
  maxOutputTokens: number | undefined;
  temperature: number | undefined;
  topP: number | undefined;
  reasoningEffort: Exclude<AgentReasoningEffort, 'max'> | undefined;
  providerOptions: Record<string, Record<string, JSONValue>> | undefined;
  signal: AbortSignal | undefined;
} {
  const raw = !!compatibleChat && /(?:^|\/)gpt-/i.test(body.wireModelId);
  const openai = raw || provider === 'openai.responses' || provider === 'openai.chat';
  const reasoningEffort = openai ? undefined : body.reasoningEffort;
  if (reasoningEffort === 'max') throw new TypeError('max reasoning requires an OpenAI model route');
  return {
    maxOutputTokens: body.maxOutputTokens,
    temperature: body.temperature,
    topP: body.topP,
    reasoningEffort,
    providerOptions: openai ? openAIOptions(body, raw) : body.providerOptions,
    signal: body.signal,
  };
}
