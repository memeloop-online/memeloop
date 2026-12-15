# memeloop-cli

Command-line compute node for the MemeLoop network.

## What is this package?

`memeloop-cli` turns any machine into a MemeLoop compute node. It can:

- Register itself with a MemeLoop relay/cloud directory.
- Run agent loops locally using the `memeloop` core runtime.
- Expose status and logs over RPC.
- Run headless browser tasks and MCP tools.

## Install

```bash
pnpm add -g memeloop-cli
# or
npm install -g memeloop-cli
```

## Usage

```bash
# Start a standalone node (SQLite control plane)
memeloop start

# Open the interactive provider/node configuration UI
memeloop config
```

### Bootstrap an SSH compute node

The CLI can install an exact `memeloop-cli` version into an unprivileged,
versioned directory on a remote Linux host. The host must already have Node.js
24+, npm, key-based SSH access, and outbound npm registry access:

```bash
# Default: require a previously verified known_hosts entry.
memeloop remote bootstrap operator@worker.example

# First connection only: explicitly opt into trust-on-first-use.
memeloop remote bootstrap operator@worker.example --accept-new-host-key

# Probe prerequisites without changing the host.
memeloop remote bootstrap operator@worker.example --dry-run
```

The command never uses `sudo`, never pipes a downloaded script into a shell,
and installs only the exact requested semantic version under
`~/.local/share/memeloop/cli/<version>`. It atomically selects that version
through `~/.local/bin/memeloop`, so selecting a previously installed version
is also the rollback mechanism. An unrelated existing executable is preserved
unless `--replace-existing-link` is explicitly supplied. SSH host-key changes
are always rejected; `--accept-new-host-key` accepts only a previously unseen
key. The same operation is exported as `bootstrapRemoteCli` for Desktop and
other trusted Node hosts.

SSH bootstrap only installs/selects the CLI. It does not start a daemon,
exchange PeerIds, or implicitly trust the SSH host. Configure the installed
node and run `memeloop start` separately.

## Configuration

The CLI reads YAML configuration files (e.g. `memeloop-cli.yaml`) for node identity, relay endpoints, and profile selection.

Configure each provider as a credential-free account with an array of model
routes. `modelId` is the local name used by agents; `wireModelId` is the model
name sent to the gateway. Replace the example URL and wire model names with
values supported by your gateway:

```yaml
name: remote-test-node
providers:
  - providerId: gateway
    providerType: openai-compatible
    baseUrl: https://gateway.example.invalid/v1
    secretRef: provider-config/gateway/api-key
    models:
      - modelId: chat
        wireModelId: example-chat
        apiMode: chat-completions
      - modelId: reasoning
        wireModelId: example-reasoning
        apiMode: responses
defaultModelConfig:
  providerId: gateway
  modelId: chat
```

Run `memeloop config` in the configuration directory to store credentials
separately from YAML. Provider entries do not accept `name` or `apiKey`.

### Pair a LAN node with a Desktop invite

Save the signed invitation copied from TidGi's Device Network settings to a
local file, then start the CLI with that exact file:

```bash
memeloop start \
  --config ./memeloop-cli.yaml \
  --data-dir ~/.local/share/memeloop/node \
  --pair-with-invite-file ./tidgi-device-invite.txt
```

The CLI verifies the invitation signature, expiry, public key, PeerId, and all
PeerId-bound WebSocket addresses before dialing. It trusts only that explicit
identity and prints the six-digit confirmation code. Compare the code and
accept the pending request in TidGi to complete bilateral trust. Unrelated mDNS
peers are never auto-trusted. Later starts omit `--pair-with-invite-file` because
the trust record is durable.

To invite a Desktop or Mobile host to this CLI node instead, print a signed,
short-lived invitation for every address the other host may dial. Each address
must end in this node's PeerId:

```bash
memeloop device invite \
  --multiaddr /dns4/worker.example.com/tcp/443/wss/p2p/12D3KooWYourCliPeerId \
  --ttl-ms 60000
```

Transfer the single JSON line through the QR/file invitation flow. The command
signs it with the selected local device identity; never edit the payload after
generation. Use `--identity <path>` when the node does not use the default
identity file.

For first-time incoming requests, run `memeloop start --interactive-pairing`
in a terminal. Use a reachable WebSocket address printed at startup for the
invitation. Compare the six digits on both devices, then type
`accept <PeerId> <code>` or `reject <PeerId> <code>` on that terminal.
Use `list` to see local pairings (including offline peers) and available
introductions. Type `pair <PeerId>` to pair through a trusted introducer.
If the introduction is no longer available, use a signed invitation. Type
`unpair <PeerId>` to revoke that exact local pairing and clear its saved
routes. Revocation survives restarts and prevents automatic reintroduction;
explicit pairing is required to restore trust. Cloud membership is separate.

Model sharing is off by default. On the model owner, run
`memeloop start --share-models-with <executor-PeerId>` (repeat for each
locally paired executor). Only ordinary mode can serve models. Unpairing
cancels active streams and removes that permission for the current process.
Omit the flag on restart to disable sharing.
With `--interactive-pairing`, type `share-models <PeerId>` after pairing,
`list` to check access, or `unshare-models <PeerId>` to cancel access and
active requests without unpairing. Interactive changes last until restart.

An executor may have no local providers. Set `ownerPeerId` to the model
owner's PeerId alongside `providerId` and `modelId` in `defaultModelConfig`
or an agent's `modelConfig`. Omit it for local execution. The owner receives
the model request, including conversation context and tool definitions;
its API credentials stay there. An unavailable owner fails the request
without substituting a same-named local model.

A paired controller can query the executor's available models for a
conversation. For example, when Windows shares with the CLI executor, a Mac
paired with that executor can select the Windows model for runs there.
This does not grant the Mac direct access to the Windows model or credentials.
Non-interactive starts do not prompt for first-time requests.

Every identity, including the default ordinary daemon, uses
`~/.memeloop/trust/<mode>/<sha256-of-local-PeerId>.json`. Replacing an
identity at the same path starts with no pairings. The CLI leaves the old
`~/.memeloop/trusted-devices.json` untouched and never imports it. After
upgrading from shared trust, pair each device again using a fresh signed
invitation, then verify the resulting PeerIds with `list`. SDK clients
should use `new FileDeviceTrustStore(deviceTrustStorePath(identity.peerId))`.
The deprecated zero-argument SDK constructor still opens the legacy shared file.

For a worker behind NAT, use the outbound `--pair-with-invite-file` flow
above with a reachable peer. The default TCP and WebSocket listeners use
ephemeral ports. After successful pairing, the CLI saves peer-bound routes
with local trust, retries offline peers on startup and every 30 seconds,
and does not need the expired invitation again. Keep the same OS account,
identity, and data directory across restarts. Use a supervisor to restart
the foreground `start` process. Set `--file-base-dir` to the intended
workspace for `file.*` tools; this is not a sandbox for terminal commands.

`file.search` accepts a directory (normal recursive ripgrep search), a single
file, or a single `.zst` file streamed through Node's Zstandard decoder into
`rg`. No `zstd` executable is required. For example, in `runToolScript`:

```js
export default async ({ tools }) =>
  tools.call('file.search', { path: 'events.jsonl.zst', pattern: 'timeout', onlyMatching: true, maxColumns: 120, maxMatches: 20 });
```

Results retain `{ pattern, path, matches, count }` and line numbers. Omit
`onlyMatching` to include line context. `maxColumns` previews long lines;
`maxMatches` stops at the requested number of output rows across files.
The hard limits are 10,000 rows and 2 MiB combined stdout/stderr. To limit
access to specific inputs, use a separate read-only root containing only
those files, with both the agent's tools and the CLI `tools.allowlist` set
to `[file.search, runToolScript]`. Do not enable shell tools for this use.

### Quorum control plane

Use real etcd when multiple CLI/controller processes must share one
authoritative control plane. Supply every client endpoint so the client can
survive a member outage. Put the password in an environment variable rather
than argv:

```bash
export MEMELOOP_ETCD_PASSWORD='replace-me'
memeloop start \
  --control-store etcd \
  --etcd-endpoints https://control-1:2379,https://control-2:2379,https://control-3:2379 \
  --etcd-username memeloop-controller \
  --etcd-ca-cert /etc/memeloop/etcd-ca.pem \
  --etcd-client-cert /etc/memeloop/controller.pem \
  --etcd-client-key /etc/memeloop/controller-key.pem
```

`EtcdControlStore` is also exported by the Node SDK for embedding. Its
resource writes, replay events, idempotency records, and logical revision are
committed in one etcd transaction. Controller leases use native etcd leases
and retain a durable monotonic fencing epoch. Membership methods add learners,
promote caught-up voters, update peer URLs, and remove members; those methods
should be exposed only to cluster administrators.

The pinned acceptance test creates a real one-voter etcd cluster, adds and
promotes two learners, enables authentication, stops the elected leader,
proves two voters still commit, proves one voter cannot commit, restores
quorum, checks fencing, and streams an authenticated backend snapshot:

```bash
pnpm --filter memeloop-cli build
node scripts/accept-etcd-quorum.mjs
```

## Linux process RuntimeClasses

Local generated-script workloads are advertised only when the CLI can prepare
its Linux sandbox. The host needs:

- a working user systemd manager and cgroup v2;
- `systemd-run`, `bwrap` (bubblewrap), and `setpriv` (util-linux);
- unprivileged user namespaces enabled.

The startup probe executes the complete cgroup, namespace, no-new-privileges,
capability-drop, seccomp, and network-isolation chain. If it fails, the node
does not advertise any process RuntimeClass, so the scheduler cannot silently
place a restricted workload into a weaker runtime. Profile workloads remain
available, and container/Swarm/Kubernetes drivers can still provide external
execution.

## Development

```bash
pnpm install
pnpm --filter memeloop-cli build
pnpm --filter memeloop-cli test
```

## License

MIT
