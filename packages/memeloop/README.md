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

## Choose a workflow

```ts
import { getBuiltinLoopProfile } from "memeloop";

const persona = getBuiltinLoopProfile("memeloop:general-assistant");
console.log(persona?.loopId); // agent-tool-loop
console.log(persona?.scriptReference); // { kind: "builtin", id: "builtin:agent-tool-loop/default" }
```

`loopId` selects the workflow's `ctx` API. `scriptReference` selects the MJS module.
The default module owns the `while` loop and calls `yield* ctx.runIteration(state)`
once per iteration. Swap the script to change the policy without changing the API.

With script discovery enabled and a Worker available, the default workflow exposes
only `runToolScript` to the model. The model supplies a separate `source` module:

```js
export default async ({ tools }) => {
  const matches = await tools.search('wiki');
  const read = matches.find(tool => tool.name === 'wikiRead');
  if (!read) return matches;
  return await tools.describe(read.name);
};
```

`await tools.list()` and `await tools.search(query)` return summaries. Use
`await tools.describe(name)` for details and the argument schema, or call a known
tool directly with `await tools.call(name, args)`. Set `agentFrameworkConfig.disabledTools`
to actual tool or group IDs, e.g. `["generateImage"]`. Changing the child catalog
does not rewrite the model request prefix in script mode. A workflow declaring
`toolDisclosure: 'native'` sends individual tool schemas instead.

See the [developer guide](https://memeloop-online.github.io/memeloop/en/) ·
[中文指南](https://memeloop-online.github.io/memeloop/) for configuration and host examples.
For model routing use `createLLMProviderFromAccountRoute` from `memeloop/llm-providers`.

## Run JavaScript directly

Use `runScript` for a workflow that only needs input or host tools. It runs independently
of the agent loop, storage, networking and model providers.

```ts
import { runScript } from "memeloop/scripts";

const stop = new AbortController();
const result = await runScript({
  input: [2, 3, 5],
  script: `export default ({ input }) => input.reduce((sum, n) => sum + n, 0)`,
  signal: stop.signal,
}); // 10
```

Pass `tools: { list, call }` to expose host operations. The host's synchronous `list()` returns tool descriptors
with a `name`, optional `description` and `parameters`. `call(name, args, signal)` receives
the cancellation signal. Inside the script, use `await tools.call(name, args)`.

Self-contained source modules run in a disposable worker. Connect the Stop action to
`stop.abort()` to interrupt synchronous computation as well as outstanding tool calls.
Node uses `process.getBuiltinModule` (Node 20.16+ or 22.3+); browsers use Web Workers.
Other hosts can supply `createWorker`. Workers isolate scheduling, not security.
For an already imported function, pass `script: myWorkflow` directly. This form runs
in the caller and cooperates with cancellation through `({ input, tools, signal })`.

## Exports

- `memeloop` – core runtime
- `memeloop/loop-api` – loop primitives and script context types
- `memeloop/scripts` – standalone JavaScript execution and worker types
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
