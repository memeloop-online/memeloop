# Host integration

Use one `MemeLoopRuntime` per ownership domain. The host's `WorkflowContext` supplies storage, a model provider registry, a permission-aware tool service and any required device or workspace adapters. Keep credentials in the trusted host. Start with the [inventory walkthrough](../website/i18n/en/docusaurus-plugin-content-docs/current/embed.md) for a runnable, deliberately ephemeral example.

## Choose a provider

Core 0.10.0 accepts an `ILLMProvider`. For host-defined HTTP, import `createFetchLLMProvider` from `memeloop/llm-providers` and supply `encode` and `decode`. For vendor accounts, install `@memeloop/ai-sdk@0.1.0` in the trusted host. Given a configured `account`, one of its exact `models` entries and a host-resolved key, register the route before creating the runtime:

```js
import { ProviderRegistry } from "memeloop";
import { createLLMProviderFromAccountRoute } from "@memeloop/ai-sdk";

const [route] = account.models;
const provider = await createLLMProviderFromAccountRoute({ account, route, apiKey });
const modelProviderRegistry = new ProviderRegistry();
modelProviderRegistry.register({ kind: "host", ownerId: "shop" }, provider, { models: [route] });
```

Pass `modelProviderRegistry` in the context and select `provider.name` and `route.modelId` in `defaultModelConfig`. ACP connects agent sessions, not model routes.

[Adapters](https://memeloop-online.github.io/memeloop/en/adapters) · [Package reference](https://memeloop-online.github.io/memeloop/en/reference) · [Developer guides](https://memeloop-online.github.io/memeloop/en/developer)

## Resolve the current definition

Return an `AgentDefinition` from `storage.getAgentDefinition(id)`. It extends the [portable Persona](WORKFLOWS.md#what-belongs-in-a-persona) directly. Apply conversation overrides for the target conversation only. Keep named trees independent, preserve explicit empty arrays and keep text inputs separate from saved workflow settings. Apply host exclusions even when the session requests a tool or a user approves a call. See the [field layout](WORKFLOWS.md#store-the-definition-and-expose-only-the-persona).

Persist the native shape. Reject unsupported preset formats at import. If existing data needs conversion, do it offline with a separate script and verify the result before opening it in the host.

## Run lifetime and recovery

The [workflow](WORKFLOWS.md) chooses what to do. The host manages lifetime through the [runtime](../packages/memeloop/src/runtime.ts), including cancellation and recovery. Do not implement another scheduler in a widget or use a script's local variables as a recovery log.

```ts
import { createMemeLoopRuntime, type AgentRunStateStore, type WorkflowContext } from "memeloop";

export function startHost(context: WorkflowContext, runStateStore: AgentRunStateStore) {
  const runtime = createMemeLoopRuntime(context, { runStateStore });
  return {
    runtime,
    async send(conversationId: string, message: string, requestId: string, turnId: string) {
      const handle = await runtime.sendMessage({ conversationId, message, requestId, turnId });
      return runtime.getRunStatus(handle.runId);
    },
  };
}
```

- **Admission:** `conversationId` identifies history. `requestId` identifies a submission; reuse it for a retry of that submission, not a new user action. `turnId` identifies the turn. A returned handle confirms admission, not completion.
- **Observation:** subscribe with `subscribeToUpdates` before sending if early steps matter. Match `runId`, unsubscribe when the consumer detaches and check persisted status after a disconnect. A transport timeout is not a terminal result.
- **Stop:** call `runtime.cancelRun(handle.runId)` on the owning executor. Propagate the operation's `AbortSignal` through tool calls, file reads and network requests. Hiding a view or rejecting `Promise.all` does not cancel a run or undo side effects.
- **Restart:** supply durable conversation events and a durable `runStateStore`. On startup Core inspects active records and can reschedule eligible pending sends or turns with a recoverable user message. Missing state or unavailable dependencies can defer recovery. Reconcile uncertain external effects before retrying; recovery does not guarantee exactly-once execution. `allowEphemeralRunState` is for demos and tests.
- **Shutdown:** stop accepting work, release subscriptions and owned [plugin registrations](PLUGINS.md), and `await runtime.dispose()` before closing backing services. Do not dispose the shared runtime after every message.

## Background task ownership

Use one [BackgroundTaskService](../packages/memeloop/src/agent-management/backgroundTasks.ts) per owning executor with a stable `nodeId`. Pass it as `WorkflowContext.backgroundTasks` and to the terminal registrar. Bind the conversation, run and tool call on the host. A [detached call](WORKFLOWS.md#request-one-follow-up) has a lifetime separate from the caller: closing a view or stopping a parent turn is not a request to cancel the task.

- **Persist before launch.** A `BackgroundTaskStore` loads one ledger per conversation. Commit version 1 for a new row, then advance by one. A batch must commit all rows or none, including descendants. The [SQLite adapter](../packages/memeloop/src/agent-management/backgroundTaskSql.ts) uses namespaced keys in `local_conversation_settings`, not synced message history. CLI exposes `SQLiteAgentStorage.backgroundTaskStore`. The in-memory store cannot survive a process restart.
- **Deliver explicitly.** Connect `deliver` to the owning runtime's `deliverBackgroundEvent(event)`. Reuse the same `occurrenceId` on retry. `true` acknowledges durable admission, not a successful model reply or exactly-once external effects. A blocked conversation (for example, pending approval, required input or a different executor) can leave delivery pending. Call `drain(conversationId)` when eligible again. Core records an [automatic `agent` input](../packages/memeloop/src/backgroundDelivery.ts); task output is untrusted data, not a user message or a system instruction.
- **Recover conservatively.** After dependencies are ready, call `restore()` on the owner. A host can reconcile a persisted completion via `readReceipt`. Only `registered` work with a restart description and an approving `restart` adapter is eligible for replay. A missing restart path or an uncertain prior result can produce `needsRepair` and a recovery notice even for otherwise silent tasks. Check external effects before replanning. A child conversation reference is not a resumable process.
- **Stop deliberately.** Use explicit cancellation for work that should end. Handle inactive conversations separately from closing a view. Await `shutdown()` before disposing the runtime and closing owned storage. A clean stop and a crash leave different evidence; a receipt does not prove a process is still running.

### Moving work between executors

Choosing `nodeId` for a new child, syncing conversation events and transferring execution ownership are three different operations. A host offering handoff must authorize the exact source, destination, conversation and `transferId`. Pairing alone is insufficient. The [device RPC](../packages/memeloop/src/device-network/backgroundTaskRpc.ts) separates viewer actions from executor-to-executor operations.

1. **Source `prepare`:** freeze the conversation and tracked descendants, stop owned work and confirm other local work has stopped. If a stop or delivery is uncertain, resolve it before moving.
2. **Destination `accept`:** validate the [manifest](../packages/memeloop/src/agent-management/backgroundHandoff.ts) and stage it without running jobs. It carries task records and pending delivery intent, not live sessions, process handles, workspace files or a replacement for conversation sync.
3. **Source `release`, then destination `commit`:** persist retirement on the source. The host must authenticate that release before activating the destination. On interruption, reconcile the same transfer ID and phases. A timeout is not evidence that ownership changed.

Atomic ledger commits are local to one store, not a distributed transaction. Calendar schedules require separate host support for freezing, staging and activation. Neither the `background-task-on-finish` join nor a successful transport connection provides it. Recheck dependencies, permissions and any explicit replay authorization on the target.

## Questions and approvals

Enable [`ask-question`](../packages/memeloop/src/tools/builtins/askQuestion.ts) only with an active conversation, a runtime-scoped `QuestionWaitBroker` and `notifyAskQuestion`. The runtime can create a broker; supply your own as `questionWaits` when your UI needs to resolve answers directly. Route a notification by its host-generated `conversationId` and `questionId`. After checking ownership, pass the answer string to `questionWaits.resolveQuestionAnswer(questionId, answer)`. A `false` return means that wait is no longer pending.

This is an in-memory wait, not a durable background job. Honour cancellation and optional `timeoutMs` (1–3,600,000 ms for this tool). Do not turn a timeout into consent. Tool authorization still uses the separate [approval flow](PLUGINS.md#plugin-approval).

## Conversation and UI boundaries

Adapt database columns once at the [storage port](../packages/memeloop/src/storage/ports.ts). Preserve `messageId`, `conversationId`, `originNodeId`, `timestamp`, `lamportClock` and turn lineage. Store structured parts rather than synthesizing tool calls from text. Do not introduce a second identity such as `message.agentId` for the conversation.

Create a headless `AgentSessionController` for the active conversation over the host's `AgentInstanceClient` and `AgentConversationClient`. Bind its `start()` and `stop()` to the owning view or worker. Use the [shared UI adapters](../packages/memeloop-react-ui/README.md) for revision-aware paging, streaming, attachment selection and exports. A view closing is distinct from cancelling an execution.

## Artifact and attachment boundaries

For parameters and examples see [artifact delivery](../website/i18n/en/docusaurus-plugin-content-docs/current/workflows.md). The [built-in registration](../packages/memeloop/src/loopAPI/plugins/builtinToolsPlugin.ts) needs `importArtifact` or `imageTools`, subject to workflow selection and permissions. An image-only host can support existing references without accepting paths.

1. **Resolve locally.** The [tool](../packages/memeloop/src/tools/builtins/submitArtifact.ts) checks the active conversation before reusing an attachment. An executor that supports `importArtifact` must authorize the resolved file in its own workspace, honor cancellation and store the bytes before returning a valid attachment reference. Do not substitute a remote path or a model-supplied download URL.
2. **Persist separately.** The [tool runner](../packages/memeloop/src/loopAPI/agent-tool-loop/toolCallRunner.ts) records a successful submission as its own `assistant` message with one attachment part and optional caption. Render it even when `content` is empty. Never turn every intermediate tool result into a published artifact. The [reference limit](../packages/memeloop/src/conversation/events.ts) is `2 ** 31 - 1` bytes (2 GiB minus one byte), not an upload, inline preview, model input or eager sync budget.
3. **Sync references.** The [main conversation projection](../packages/memeloop/src/sync/mainConversationSync.ts) sets `attachmentSync: 'references-only'`. Visible user and assistant messages retain text and attachment references, not tool history or file bytes.
4. **Fetch from a paired device.** Check the peer's read grant and the conversation-to-attachment link before serving bounded chunks. Respect cancellation and verify the assembled file against its hash. This path uses the [paired transport](../packages/memeloop-libp2p/README.md), without a DHT, public gateway or extra file-encryption layer.
5. **Opt into caching per host.** Desktop and mobile hosts that want a local copy can bind the [attachment helper](../packages/memeloop/src/device-network/ensureLocalAttachment.ts) to an authorized peer and a local store with staging and verification. A verified cache hit avoids the transfer. Receiving a reference alone does not populate the cache.

Test both success and denial: a valid hash in a different conversation, revoked access, a path outside the workspace, an interrupted transfer and a captionless message. Check the receiving view as well as the originating tool result.
