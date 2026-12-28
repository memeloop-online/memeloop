# @memeloop/libp2p

Optional concrete libp2p transport, identity, pairing, relay, and cloud-grant
adapter for MemeLoop hosts.

The portable `memeloop` package owns device-network protocols and interfaces
but deliberately installs no TCP, mDNS, WebSocket, relay, or libp2p runtime.
Hosts that need peer networking install this package explicitly.

Node and Electron hosts import `Libp2pDeviceNetworkService` from
`@memeloop/libp2p`. This default entry supports TCP, WebSocket, circuit-relay,
bootstrap, and mDNS discovery.

Browser and React Native hosts import the same class name from
`@memeloop/libp2p/browser`. The browser entry supports WebSocket bootstrap and
circuit relay, and deliberately excludes Node TCP and mDNS dependencies:

```ts
import { Libp2pDeviceNetworkService } from "@memeloop/libp2p/browser";
```

Both entries export `CloudDeviceAuthorizer` and the identity, signature,
connection-grant, and relay-token helpers.

## Remote work and ownership

Pairing supplies a route, not a grant to execute or migrate work. Core's
`agent-delegate` takes an optional `nodeId` for a new remote child. It does not
move the parent or its existing jobs. A host implementing background task RPC
must authorize the conversation and transfer endpoints, confirm the source
has released ownership and recheck execution policy at the destination.
Conversation sync alone does not copy live processes or workspace files.
See [workflow examples](https://memeloop-online.github.io/memeloop/en/workflows)
· [工作流示例](https://memeloop-online.github.io/memeloop/workflows).

## Conversation attachments

With Core's `mainConversationSyncStorage`, peers sync visible text and attachment
references only. To serve bytes on demand, verify the paired peer's
grant for the requested conversation and check that the conversation references
the requested `contentHash` before reading a bounded range. Pairing, a reachable
relay or knowledge of a hash alone is insufficient. The transfer uses the existing
paired connection without a DHT, content gateway or additional file encryption.
Local caching is opt-in for desktop and mobile hosts.

See [workflow artifact delivery](https://memeloop-online.github.io/memeloop/en/workflows)
for the user-facing contract.
