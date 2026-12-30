# memeloop

Embed JavaScript workflows, model routing, tool calls and conversation sync in a
host application. Core defines the storage and networking interfaces. The CLI
provides a SQLite implementation; `@memeloop/libp2p` is a separate transport.

[Adapters](https://memeloop-online.github.io/memeloop/en/adapters) · [Package reference](https://memeloop-online.github.io/memeloop/en/reference) · [Developer guides](https://memeloop-online.github.io/memeloop/en/developer)

## Install

Use the matching workspace package if this version is not in your registry.

```bash
pnpm add memeloop@0.10.0
# or
npm install memeloop@0.10.0
```

## Customize a Persona

A `Persona` is a portable preset. Its `workflow` selects the MJS module that controls
the turn. Keep that workflow and give a reviewer its own instructions:

```ts
import { getBuiltinPersona, type AgentDefinition, type Persona } from "memeloop";

const base = getBuiltinPersona("memeloop:general-assistant");
if (!base?.workflow) throw new Error("Missing general assistant workflow");
const reviewer: Persona = {
  id: "team:reviewer",
  name: "Reviewer",
  description: "Check reports against their sources.",
  workflow: base.workflow,
  contributions: {
    prompts: [{ id: "system", role: "system", text: "Flag unsupported claims." }],
  },
};
const definition: AgentDefinition = {
  ...reviewer,
  toolPolicy: { disabledTools: ["conversation-send"] },
};
```

Use `getBuiltinPersonas()` to populate a picker. Store the Persona as written.
`AgentDefinition` extends it with host fields; share `reviewer`, not the host's
`definition`. The optional `contributions` can supply main roots (`prompts`),
named trees (`promptTrees`) and scalar `settings`. Omit a tree to inherit it;
use `[]` to clear it. In the workflow's `capabilities.promptTemplate`, `persona`
selects the main tree and `persona:rules` selects `contributions.promptTrees.rules`.

## Delegate or wait for an answer

The default workflow uses script discovery when available. In `run-tool-script`
source, `await tools.tree()` returns `{ root, count }[]`. Browse a group with
`await tools.tree('agent')` or search with `await tools.search('delegate')`.
Both return short summaries. Use `await tools.describe(name)` for the full
description and argument schema. If you know the name and arguments, call
directly. This example waits for a child on a host that provides the requested profile:

```js
export default async ({ tools }) =>
  tools.call("agent-delegate", {
    profileId: "memeloop:general-assistant",
    prompt: "List the assumptions in the report.",
    background: false,
  });
```

The script receives `summary` and `conversationRef`. With a background service,
omit `background` for a receipt and no automatic follow-up, or use
`background: { resume: 'Review the findings.' }`. For one follow-up across
several detached jobs, use `background-task-on-finish` with their `afterTasks` IDs and a
`resume` instruction. The host owns delivery, cancellation and recovery.
`ask-question` waits for human input where supported; `artifact-submit` delivers
an attachment in the current conversation. Neither is implied by delegation.

See [workflow examples](https://memeloop-online.github.io/memeloop/en/workflows) ·
[工作流示例](https://memeloop-online.github.io/memeloop/workflows) for tool selection,
named prompt trees, native disclosure and attachment access.
For vendor accounts, install `@memeloop/ai-sdk@0.1.0` in the host. Import
`createLLMProviderFromAccount` (all routes) or `createLLMProviderFromAccountRoute`
(one route) from `@memeloop/ai-sdk`. See the [inventory example](https://memeloop-online.github.io/memeloop/en/embed).

## Run JavaScript directly

Use [`runScript` from `memeloop/scripts`](https://memeloop-online.github.io/memeloop/en/)
when you only need input or host tools. The guide shows a runnable example and
the host's `ScriptTools.list()` and `call` contract. The host supplies the
authorized definitions synchronously; scripts browse them with `tree` and
`search`. No conversation storage or provider is required.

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
- `memeloop/llm-providers` – provider contracts and the generic `createFetchLLMProvider` HTTP adapter

## Composer actions

A workflow can export text actions alongside its MJS entry point. Each action has a stable
`id`, a `label` for the search menu, and optional `fieldLabel` and `description`.
The host can store submitted text in `workflowInputs` on the conversation override,
alongside `toolPolicy` and outside `contributions`. For example, declare `brief` in the module:

```js
export const capabilities = {
  composerActions: [{ id: "brief", kind: "text", label: "Edit brief", fieldLabel: "Brief" }],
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
