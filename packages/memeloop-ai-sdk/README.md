# @memeloop/ai-sdk

Use AI SDK models with MemeLoop's portable request and stream protocol. Install `memeloop` alongside this adapter. The examples are ES modules. The first sends a real request and may incur charges.

```sh
pnpm add memeloop @memeloop/ai-sdk
```

## Node: route an account by logical model ID

The root entry loads vendor factories on demand. Keep credentials in the trusted host, not in account data or model requests.

```js
import { createLLMProviderFromAccount } from '@memeloop/ai-sdk';
import { collectPortableLlmTextResponse } from 'memeloop';

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error('Set OPENAI_API_KEY in the host');
const route = { modelId: 'fast', wireModelId: 'gpt-4o-mini', apiMode: 'responses' };
const account = { providerId: 'team', providerType: 'openai', models: [route] };
const provider = await createLLMProviderFromAccount(account, { apiKey });
const result = await provider.chat({
  providerId: account.providerId,
  logicalModelId: route.modelId,
  wireModelId: route.wireModelId,
  apiMode: route.apiMode,
  messages: [{ role: 'user', content: 'What is a lunar eclipse?' }],
  maxOutputTokens: 120,
  stream: true,
});
console.log(await collectPortableLlmTextResponse(result));
```

For just one declared route, import `createLLMProviderFromAccountRoute` from the same entry and call `await createLLMProviderFromAccountRoute({ account, route, apiKey })`. For an OpenAI-compatible server set `providerType: 'openai-compatible'` and an explicit `baseUrl` on the account. Select `chat-completions` or `responses` to match the server. A request must match the configured provider, logical model, wire model and API mode.

## Portable hosts / Metro: supply the model

Import the subpath directly. It does not import the account factories. This example uses `pnpm add @ai-sdk/openai` in the host and a trusted gateway that accepts short-lived session tokens. Never bundle a vendor key in a client app.

```js
import { createAiSdkProvider } from '@memeloop/ai-sdk/provider';
import { createOpenAI } from '@ai-sdk/openai';

export function createGatewayProvider(baseURL, sessionToken) {
  const gateway = createOpenAI({ baseURL, apiKey: sessionToken });
  return createAiSdkProvider({
    name: 'team',
    modelId: 'fast',
    apiMode: 'responses',
    createModel: (wireId = 'gpt-4o-mini') => gateway.responses(wireId),
  });
}
```

The returned provider accepts the same `chat` request as above. The host must choose an allowed wire ID and supply Fetch and Web Streams support. Enforce model access at the gateway. If you already have HTTP codecs and do not need AI SDK, use `createFetchLLMProvider` from `memeloop/llm-providers` instead.
