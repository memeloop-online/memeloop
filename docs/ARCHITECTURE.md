# Package boundaries

An application chooses a conversation and an executor. The executor runs a workflow against the tools and model route it can actually provide. The UI consumes conversation events; it does not drive another copy of the workflow.

| Change | Owner |
| --- | --- |
| Workflow execution, model requests, tool checks, canonical events and sync projections | [Core](../packages/memeloop/README.md) |
| Node configuration, local workspace policy, SQLite, SSH bootstrap and process management | [CLI](../packages/memeloop-cli/README.md) |
| Vendor model construction and account routing | [AI SDK adapter](../packages/memeloop-ai-sdk) |
| ACP client and agent over stdio (not model inference) | [ACP adapter](../packages/memeloop-acp) |
| Peer identity, pairing, grants, discovery and transport adapters | [libp2p](../packages/memeloop-libp2p/README.md) |
| Session display, bounded timeline, Web and Native controls | [React UI](../packages/memeloop-react-ui/README.md) over Core's `AgentSessionController` |
| Portable resource requests and watches | [Protocol](../packages/memeloop-protocol/README.md) and [Tauri bridge](../packages/memeloop-protocol-rust/README.md) |
| Credentials, approval UI, durable stores, device choice and access to platform services | [Host integration](HOST_INTEGRATION.md) |

[Adapters](https://memeloop-online.github.io/memeloop/en/adapters) · [Package reference](https://memeloop-online.github.io/memeloop/en/reference) · [Developer guides](https://memeloop-online.github.io/memeloop/en/developer)

## Trace one request

1. The host calls `createMemeLoopRuntime` and submits a message. [Runtime admission](../packages/memeloop/src/runtime.ts) binds the request to a run and resolves the [host's agent definition](WORKFLOWS.md#store-the-definition-and-expose-only-the-persona) and model route.
2. The [workflow](WORKFLOWS.md) chooses the next operation. A model request can lead to several tool calls or a delegated conversation. A tool schema describes input, not authority.
3. Core records canonical events through the host's storage port. The local session, the next model request and another device may each see a different projection of the same events. Do not rebuild history from rendered text.
4. Hosts can use the paired-device protocol for remote execution or sync. Neither a model provider nor a relay is the source of truth for conversation history.

Host integrations such as an editor protocol, Wiki or messaging service translate external events at the edge. Keep transport-specific types out of the portable runtime. For [delegated conversations](AGENT_ORCHESTRATION_PLAN.md#delegate-a-conversation), the target host resolves the profile and enforces its own permissions.

## Verify a change

Build workspace dependencies before testing consumers of generated declarations. The root [scripts](../package.json) define the build order. For runtime behavior start with the [scripted provider tests](../packages/memeloop/src/__tests__/runtime.agentToolLoop.pipeline.test.ts). For Node-specific storage, execution and transport tests see the [CLI testing guide](../packages/memeloop-cli/TESTING_GUIDE.md).

See the [documentation map](README.md) for extension points and historical design records.
