# Loop API

`loopId` selects the `ctx` API available to a workflow. `scriptReference` selects the MJS module that uses it. Keep the same `loopId` when replacing the workflow with another script that uses the same primitives. The script owns the control flow; the host supplies adapters.

## Calling several tools from one model response

The default MJS declares `toolDisclosure: 'script'`. With a Worker and an enabled
`runToolScript` entry point, the provider sees only that one tool. Its `source`
argument is a separate ES module supplied by the model. This module receives
the conversation's `tools` API, not the workflow's `ctx`. For example, in a
TidGi conversation with `wiki-search` available:

```js
export default async ({ tools }) => {
  const filters = ['[tag[Project]]', '[tag[Meeting]]'];
  return Promise.all(filters.map(filter => tools.call('wiki-search', {
    workspaceName: 'wiki', searchType: 'filter', filter, limit: 3,
  })));
}
```

`await tools.list()` and `await tools.search(query)` return names and short
descriptions. Use `await tools.describe(name)` for the full description,
workspace guidance and argument schema when available. A known tool can be
called directly with `await tools.call(name, args)`. Calls can
depend on earlier results, including those of another `runToolScript`. The chat
records each child under its immediate parent; the model receives the enclosing
script's return value. Hosts contribute application tools through their normal
registry and `canCallFromScript`, and each child follows the conversation's
usual approval and cancellation path.

Use actual tool or group IDs in `agentFrameworkConfig.disabledTools`. A disabled
group also blocks its registered call aliases. Discovery never grants permission.
In script mode, changes to the child catalog or these exclusions do not rewrite
the provider request prefix. A custom workflow can instead declare
`toolDisclosure: 'native'` in `capabilities` to send individual tool schemas to
the provider. This is also the fallback when the script entry point is unavailable.

## Inviting another conversation

A workflow opts into incoming messages with `capabilities.inbox: true`. The
default assistant does this. An `@` invitation saves the source message first;
the recipient gets its conversation title, message ID, author and a short
preview. Use `conversation_readMessages` with `{ conversationId, messageId,
before, after }` to read around that message, or `{ conversationId, tail }` to
read the latest messages. To reply, use `conversation_send` with the target
`conversationId`, a stable `deliveryId` and either `message` or `messageIds`.

Idle recipients wake on the saved invitation. During a run, the workflow
appends incoming invitations at a model request boundary, after the preceding
tool results. That request retains its copy of the preview and IDs on retry.
Renaming the source changes the title shown in the chat UI; the earlier model
request still contains the title it originally received.

## Using generated images in a conversation

With an image model assigned, `generateImage` accepts a `prompt` and optional
`referenceImages` (attachment content hashes). Keep the returned attachment
reference when sharing the image with another device. The generating host can
also expose a local file path to its own tools. `updateAvatar` takes an image
attachment's `contentHash` and updates the current conversation. The **Generate
avatar** menu action prepares a draft so the user can edit the request before
sending it.

## Two built-in loop types

### `AgentToolLoop` (default, `loopId: "agent-tool-loop"`)

The [default MJS](../packages/memeloop/src/loops/agent-tool-loop/default.mjs)
owns the `while` loop. It starts a turn, freezes the inbox before each
`yield* ctx.runIteration(state)`, and decides whether to continue, including
whether a turn-end hook supplied more input. It calls `ctx.stopTurn(state)` in
`finally`. Each iteration uses Core's model and tool primitives:

1. Build messages from conversation history (plus prompt plugins)
2. Call the LLM and stream the response
3. Parse tool calls from the assistant output
4. Gate each tool through the permission system (PreToolUse hooks, layered rules)
5. Execute allowed tools and persist results
6. Return the iteration outcome to the script

This loop is the default agent/tool loop. It is registered under loop id `"agent-tool-loop"` and used by built-in profiles such as `memeloop:general-assistant`, `memeloop:code-assistant`, and `memeloop:playwright`.

**Source:** `packages/memeloop/src/loopAPI/agent-tool-loop/` and `packages/memeloop/src/loops/agent-tool-loop/`

### `AgentAgentLoop` (`loopId: "agent-agent-loop"`)

The AgentAgent loop orchestrates child agents. It does NOT call the LLM directly. Instead, a script drives the coordination logic:

- Run worker agents on the original goal
- Run reviewer agents against the candidate output
- Send failed reviews back to workers or fixers until the work is approved or the iteration budget is exhausted

The loop is controlled by an `.mjs` script that receives a runtime `ctx` object.
Scripts may be `async` functions that call `ctx.finish(...)`, or async generators that yield `AgentLoopStep` values directly.

The bundled AgentAgent workflow is `builtin:agent-agent-loop/quality-gate`. It implements a goal-driven work/review/fix loop:

```js
export default async function run(ctx) {
  let attempt;
  const history = [];

  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    attempt = await ctx.runParallel({
      agents: workersFor(iteration),
      prompt: workPrompt(ctx.input.message, attempt, history),
    });

    const review = await ctx.runParallel({
      agents: reviewers,
      prompt: reviewPrompt(ctx.input.message, attempt, history),
    });

    history.push({ iteration, attempt, review });
    if (review.results.every((result) => /^APPROVED\b/im.test(result.text))) {
      ctx.finish(attempt.text);
      return;
    }
  }

  ctx.finish(finalUnapprovedAttemptWithReviewTrail(attempt, history));
}
```

Profiles configure `metadata.workers`, `metadata.reviewers`, optional `metadata.fixers`, and `metadata.maxIterations`. The base API only provides run/state/checkpoint primitives; approval policy and retry behavior live in the `.mjs` workflow.

No review/split/verify API methods exist in the base runtime — these are all plain JavaScript.

The script context deliberately stays primitive. The canonical type is
`AgentAgentLoopScriptArguments` (exported as `AgentAgentScriptContext`) in
`packages/memeloop/src/loopAPI/agent-agent-loop/loop.ts`:

```ts
interface AgentAgentScriptContext {
  /** Parent turn input. `input.message` is the user's original goal. */
  input: AgentLoopInput;
  /** Active profile; scripts read their own workflow metadata from `profile.metadata`. */
  profile?: LoopProfile;
  /** Worker agents normalized from `context.agents` / `profile.metadata.agents`. */
  agents: AgentAgentDescriptor[];
  /** Read raw agent entries from `profile.metadata[key]` (e.g. "workers", "reviewers", "fixers"). */
  getAgentEntries(key?: string): AgentAgentConfigEntry[];

  /** Run one child agent and collect its yielded steps into a text result. */
  runAgent(input: AgentAgentRunAgentInput): Promise<AgentAgentRunAgentResult>;
  /** Run child agents concurrently. */
  runAgents(inputs: AgentAgentRunAgentInput[]): Promise<AgentAgentRunAgentResult[]>;
  /** Run a batch of agents in order, aggregating results and failures. */
  runSequential(input?: AgentAgentBatchRunInput): Promise<AgentAgentBatchRunResult>;
  /** Run a batch of agents concurrently, aggregating results and failures. */
  runParallel(input?: AgentAgentBatchRunInput): Promise<AgentAgentBatchRunResult>;
  /** Format a batch result for final delivery or an intermediate report. */
  formatAgentResults(
    result: AgentAgentBatchRunResult,
    options?: AgentAgentFormatResultsOptions,
  ): string;
  /** Emit a formatted batch result as the loop's final user-visible message. */
  finishAgentResults(
    result: AgentAgentBatchRunResult,
    options?: AgentAgentFormatResultsOptions,
  ): void;

  /** Emit a raw loop step upstream (helpers already emit progress). */
  emit(step: AgentLoopStep): void;
  /** Emit a final user-visible message and end the script's work. */
  finish(message: string | AgentLoopStep): void;
  /** True when the host cancelled this run; long scripts should check this between phases. */
  isCancelled(): boolean;
  log(event: string, data?: Record<string, unknown>): void;
  state: AgentLoopRuntime["state"];
  checkpoint: AgentLoopRuntime["checkpoint"];
}
```

Every member is a **scheduling / state / event primitive**. There is no
`reviewers`, `revisers`, `runQualityLoop`, `review`, `split`, or `verify` method:
those workflow nouns live only inside `.mjs` scripts and profile metadata. This
keeps the loop API generic while letting scripts express higher-level patterns
(review-and-revise, fan-out, quality gate, retry) as regular JavaScript control flow.

**Source:** `packages/memeloop/src/loopAPI/agent-agent-loop/` and `packages/memeloop/src/loops/agent-agent-loop/`

## LoopRegistry

Each runtime owns a `LoopRegistry` (in `packages/memeloop/src/loopAPI/registry.ts`) that holds:

- **Loop definitions** — registered via `registerLoop({ id, name, description, createRunner })`
- **Loop profiles** — registered via `registerProfile(profile)`, each describing which loop, which `.mjs` script, which prompts, and which plugins to use
- **Loop plugins** — registered via `registerPlugin(plugin)`, each adding tools, hooks, or other capabilities

### Resolution order

```
AgentDefinition / LoopProfile
  → profile.loopId (default: "agent-tool-loop")
  → loopRegistry.getLoop(loopId)
  → loop.createRunner(context) with the selected profile
  → resolve profile.scriptReference and supply the loop-specific ctx
  → runner(input) → AsyncIterable<AgentLoopStep>
```

## LoopProfile

A `LoopProfile` is a JSON-serializable configuration that fully describes an agent:

```json
{
  "id": "example:research",
  "name": "Research Assistant",
  "description": "Research without image generation.",
  "loopId": "agent-tool-loop",
  "scriptReference": { "kind": "builtin", "id": "builtin:agent-tool-loop/default" },
  "agentFrameworkConfig": {
    "prompts": [{ "id": "system", "role": "system", "text": "Help with research." }],
    "plugins": [],
    "disabledTools": ["generateImage"]
  }
}
```

`getBuiltinLoopProfiles()` loads profiles from `packages/memeloop/src/loopProfiles/`.
The general persona supplies a prompt, not a fixed tool list. The workflow
selects optional capabilities and the host determines what is available.

## LoopPlugins

A `LoopPlugin` is a capability extension point:

```ts
interface LoopPlugin {
  id: string; // Unique id, e.g. "builtin:spawn-agent"
  targetLoopId?: string; // "*" for all loops
  install?: (context, config?) => void; // Mutates the runtime context
}
```

Plugins are registered with the loop registry. When a profile is loaded, the registry calls `installPluginsForProfile(profile)` to install only the plugins the profile requested.

## Host integration

Hosts (Desktop, CLI, Cloud) create one `MemeLoopRuntime` per ownership domain,
inject host-owned storage/network/model/tool ports, and dispose it during host
shutdown. Core creates runtime-scoped loop, prompt-plugin, hook, schema, profile,
approval, and question-wait registries. A host or trusted runtime plugin may add
platform capabilities to those explicit registries; it must not mutate an
ambient process-global registry or re-implement loop resolution.

Production integration uses the durable runtime boundary:

```ts
import { createMemeLoopRuntime } from "memeloop";

const runtime = createMemeLoopRuntime(context, {
  runStateStore: durableRunStateStore,
});

const handle = await runtime.sendMessage({
  conversationId,
  definitionId,
  message,
  userMessage,
  requestId, // stable idempotency key owned by the caller/work item
  turnId,
});

// Observe handle.runId through getRunStatus/subscribeToUpdates. Cancel that
// exact run when appropriate; do not infer completion from an IPC timeout.
await runtime.dispose();
```

`context` is the host-supplied `AgentFrameworkContext` (`storage`, `llmProvider`,
`tools`, `syncAdapters`, `network`, `logger`, …). `runStateStore` and conversation
events are durable production requirements. The host never re-implements the
tool loop, bounded history projection, message normalization, retry identity, or
turn lifecycle; Core owns those. `createAgentLoopRunner` remains the lower-level
adapter for a managed orchestration driver that already owns those durable
boundaries.

## Contract types

All loop contracts live in `packages/memeloop/src/loopAPI/types.ts`:

- `AgentLoopInput` — standard input (`conversationId`, `message`, `runId`,
  `signal`, frozen `modelRoute`, and either a pending or already-persisted user root)
- `AgentLoopStep` — standard output step (thinking | tool | message | permission_request)
- `AgentLoopGenerator` — `AsyncIterable<AgentLoopStep>`
- `AgentLoopDefinition` — registered loop metadata and factory
- `LoopProfile` — full agent profile
- `LoopPlugin` — capability extension point
- `AgentLoopRuntime` — runtime context passed to loop scripts

No strategy methods (review, split, verify, goal) exist in these types. All orchestration patterns are expressed through script-level control flow and profile configuration.
