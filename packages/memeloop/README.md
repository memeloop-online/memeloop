# memeloop

Embed JavaScript workflows, model routing, tool calls and conversation sync in a
host application. Core defines the storage and networking interfaces. The CLI
provides a SQLite implementation; `@memeloop/libp2p` is a separate transport.

## Install

```bash
pnpm add memeloop
# or
npm install memeloop
```

## Customize a Persona

A `Persona` is a portable preset. Its `scriptReference` selects the MJS workflow
that controls the turn. To change instructions without changing the workflow:

```ts
import { getBuiltinPersonas, toPersona, toStoredPersona, type Persona } from "memeloop";

const presets: Persona[] = getBuiltinPersonas();
const reviewer = presets.find(p => p.id === "memeloop:general-assistant");
if (!reviewer) throw new Error("Missing general assistant");
reviewer.contributions.prompts = [
  { id: "review", role: "system", text: "Check reports against their sources." },
];
const profile = toStoredPersona(reviewer);
const editable = toPersona(profile);
console.log(editable.contributions.prompts);
```

`getBuiltinPersonas()` returns fresh presets. `contributions` can supply a main tree (`prompts`),
named trees (`promptTrees`) and primitive `settings`. The workflow selects trees
with `capabilities.promptTemplate`. `toStoredPersona(reviewer)` converts the preset
to the host's storage format without saving it. `toPersona(profile)` returns a
detached preset without host tool policy, plugins or model routes. It throws
`TypeError` if the profile lacks an explicit `scriptReference`.

Both `agent-tool-loop` and `agent-agent-loop` expose a read-only `ctx.persona`
getter to workflow scripts. Each read returns a detached Persona if the active
profile has an explicit `scriptReference`, otherwise `undefined`.

The default workflow uses script discovery when available. Its `runToolScript`
module can delegate with `tools.call('spawnAgent', ...)` and deliver a file with
`tools.call('submitArtifact', ...)` if those operations are enabled. The host
manages run lifetime, cancellation and recovery through Core.
See [workflow examples](https://memeloop-online.github.io/memeloop/en/workflows) ·
[工作流示例](https://memeloop-online.github.io/memeloop/workflows) for tool selection,
named prompt trees, native disclosure and attachment access.
For model routing use `createLLMProviderFromAccountRoute` from `memeloop/llm-providers`.

## Run JavaScript directly

Use [`runScript` from `memeloop/scripts`](https://memeloop-online.github.io/memeloop/en/)
when you only need input or host tools. The guide shows a runnable example and
the host's `list` and `call` contract. No conversation storage or provider is required.

Self-contained source modules run in a disposable worker. Connect the Stop action to
`stop.abort()` to interrupt synchronous computation as well as outstanding tool calls.
Node uses `process.getBuiltinModule` (Node 20.16+ or 22.3+); browsers use Web Workers.
Other hosts can supply `createWorker`. Workers isolate scheduling, not security.
For an already imported function, pass `script: myWorkflow` directly. This form runs
in the caller and cooperates with cancellation through `({ input, tools, signal })`.

## Exports

- `memeloop` – core runtime
- `memeloop/loop-api` – workflow primitives and script context types
- `memeloop/scripts` – standalone JavaScript execution and worker types
- `memeloop/llm-providers` – unified LLM provider factory

## Composer actions

A workflow can export text actions alongside its MJS entry point. Each action has a stable
`id`, a `label` for the search menu, and optional `fieldLabel` and `description`.
The host can store submitted text in `agentFrameworkConfig.workflowInputs` for
the conversation, outside the Persona. For example, declare `brief` in the module:

```js
export const capabilities = {
  composerActions: [{ id: 'brief', kind: 'text', label: 'Edit brief', fieldLabel: 'Brief' }],
};
```

The default assistant workflow contributes a goal action with `handler: 'goal'`
and declares `goal: true` to enable the goal lifecycle.

## Model parameters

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
