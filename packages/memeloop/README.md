# memeloop

Core runtime for MemeLoop: a local-first, multi-agent framework that runs across Desktop, CLI, Mobile, and Cloud.

## What is this package?

`memeloop` provides the shared runtime used by every MemeLoop host:

- **Agent loop framework** (`loopAPI` / `loops`) – ReAct tool-loop and sub-agent orchestration primitives.
- **Loop registry & profiles** – register built-in loops, tool plugins, prompts, and LLM providers, then create a runner for a profile.
- **Storage & sync engine** – SQLite-backed persistence with TiddlyWiki integration and conflict-aware sync.
- **LLM providers** – unified provider entry point over the `ai` SDK (OpenAI, Anthropic, Google, Groq, Ollama, etc.).
- **libp2p networking** – peer discovery, relay, and encrypted channels between nodes.
- **IM adapter** – bridge agents to chat-style interaction.

## Install

```bash
pnpm add memeloop
# or
npm install memeloop
```

## Usage

```ts
import { createAgentLoopRunner, registerBuiltinLoops, registerBuiltinToolPlugins } from "memeloop";

registerBuiltinLoops();
registerBuiltinToolPlugins();

const runner = createAgentLoopRunner({ profileId: "general-assistant" });
```

For LLM provider setup:

```ts
import { createLanguageModel } from "memeloop/llm-providers";

const model = createLanguageModel({
  provider: "openai",
  modelId: "gpt-4o",
  apiKey: process.env.OPENAI_API_KEY,
});
```

## Exports

- `memeloop` – core runtime
- `memeloop/loop-api` – loop primitives and script context types
- `memeloop/llm-providers` – unified LLM provider factory

## Composer actions

A workflow can export text actions alongside its MJS entry point. Each action has a stable
`id`, a `label` for the search menu, and optional `fieldLabel` and `description`.
The host stores submitted text in the conversation's framework configuration.
The workflow reads that text from its profile on the next turn:

```js
export const capabilities = {
  composerActions: [{ id: 'brief', kind: 'text', label: 'Edit brief', fieldLabel: 'Brief' }],
};

export default function run(ctx) {
  const brief = ctx.profile?.agentFrameworkConfig?.workflowInputs?.brief ?? '';
  // Use the brief in the workflow's prompt or loop.
  ctx.finish(brief);
}
```

The default assistant workflow contributes a goal action with `handler: 'goal'`
and declares `goal: true` to enable the goal lifecycle.

Model catalogs can declare `reasoningEfforts`, `temperature`, and `maxOutputTokens` on a
model or in a provider's `parameterDefaults`. A model's declaration takes precedence,
including `false` or an empty effort list. `limit.output` sets the upper bound for a
declared `maxOutputTokens` field.

## Development

```bash
pnpm install
pnpm --filter memeloop build
pnpm --filter memeloop test
```

## License

MIT
