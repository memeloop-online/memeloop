# memeloop-cli

Command-line compute node for the MemeLoop network.

## What is this package?

`memeloop-cli` turns any machine into a MemeLoop compute node. It can:

- Register itself with a MemeLoop relay/cloud directory.
- Run workflows locally using the `memeloop` core runtime.
- Expose status and logs over RPC.
- Run headless browser tasks and MCP tools.

For [subagents and artifact delivery](https://memeloop-online.github.io/memeloop/en/workflows), check the tools on the **executing node**. The CLI provides `artifact-submit` path import on trusted workers with SQLite storage. The file must pass the current conversation's file-read policy and stay inside that node's authorized workspace. Pairing a device or bootstrapping over SSH does not grant file access.

[Adapters](https://memeloop-online.github.io/memeloop/en/adapters) · [Package reference](https://memeloop-online.github.io/memeloop/en/reference) · [Developer guides](https://memeloop-online.github.io/memeloop/en/developer)

## Install

Use Node.js 24+. These commands target the workspace version; check your registry before installing.

```bash
pnpm add -g memeloop-cli@0.9.0
# or
npm install -g memeloop-cli@0.9.0
```

## Usage

```bash
# Start a standalone node (SQLite control plane)
memeloop start

# Open the interactive provider/node configuration UI
memeloop config

# Interactive chat (also the default when running just `memeloop`)
memeloop chat

# Print one reply from an argument or piped stdin
memeloop chat --print --prompt "Explain this project in two sentences."
printf '%s\n' 'What is a compute node?' | memeloop chat --print
```

`--print` and `--prompt` belong to `chat`, not the top-level command.
Print mode waits for foreground commands and does not accept background work.
If no provider is configured, it writes an error to stderr and exits nonzero.

### Connect an ACP agent

Run `memeloop acp` to serve a trusted client over stdio. To act as a client instead, install the separate Codex adapter in a trusted project (or provide native `codex-acp` on PATH):

```sh
npm install @agentclientprotocol/codex-acp@2.18.0
memeloop acp run --agent codex --prompt "Explain this project" --json
memeloop acp run --agent codex --resume SESSION_ID --prompt "Summarize"
```

`--json` belongs to `acp run`. Read stdout one JSON object per line: the session ID (`sessionId`), updates and the final result (`stopReason`). Replace `SESSION_ID` with that ID. For another ACP executable, pass its path to `--agent` and repeat `--arg` for its arguments. The CLI denies permission requests, but the agent can still use its own credentials and tools and incur costs.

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
node and run `memeloop start` separately, or use on-demand startup below.

### On-demand startup over SSH (Unix)

`memeloop remote ensure` runs **on the worker**. It returns the running
node's PeerId and current addresses as JSON, starting one detached process
if necessary. The standard layout is `~/.memeloop/node/` for the database,
`memeloop-cli.yaml` and `daemon.log`, with `~/.memeloop/workspace/` as the
default file tool root. Set `fileBaseDir` in the YAML for a project directory.

For a paired node, use `memeloop remote ensure --peer <peerId>`. Recovery
requires the existing identity and database. Concurrent logins share the
same launch. A changed identity requires explicit pairing again.

TidGi stores the SSH alias on the initiating desktop only. For an existing
pairing, select the alias in device details once. Automatic sync, manual
sync and remote calls try the existing device connection before SSH.
SSH requires a known host key and non-interactive authentication; actual
messages and sync use the paired libp2p connection.

On Linux with a systemd user manager, `memeloop remote autostart enable`
enables startup at the next user-manager start. Use `disable` to remove
the managed service. Neither command restarts a running daemon. Starting
before login depends on the administrator's user lingering policy.
For containers without systemd, use on-demand startup.

## Configuration

The CLI reads YAML configuration files (e.g. `memeloop-cli.yaml`) for node identity, relay endpoints, and Personas.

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

### Personas and local execution

An `agents` entry can be just a portable Persona. Only `id`, `name`, and
`description` are required. For example, add this to the same YAML file:

```yaml
agents:
  - id: notes-reviewer
    name: Notes reviewer
    description: Review a draft and identify missing sources.
    workflow:
      kind: builtin
      id: builtin:agent-tool-loop/default
    contributions:
      prompts:
        - id: system
          role: system
          children:
            - id: instructions
              text: Flag unsupported claims and cite the relevant note.
      settings:
        defaultSendMode: queue
```

`workflow` is the only workflow selector. Use `kind: builtin` with `id`,
`kind: specifier` with `specifier`, or `kind: source` with `source` and
an optional `name`. Local script admission still applies. Omit `workflow`
when the host supplies the script or no MJS is needed. `version` is optional.
`contributions.promptTrees` holds named trees used only when a workflow
requests them. A conversation inherits omitted prompts; `prompts: []`
intentionally clears them. Project memory is added only at execution and
preview time, never written back into the Persona.

For a local `AgentDefinition`, put optional `modelConfig`, `workflowInputs`
(string values), and `toolPolicy` alongside `contributions`, not inside it.
`toolPolicy.allowedTools` selects native tools, `disabledTools` excludes
tools from discovery and execution, and `options` is keyed by tool ID.
Session choices can narrow a host selection, but cannot lift exclusions or
change the host's approval rules. These bindings are not part of the
portable Persona exposed to MJS.

Wiki tiddlers tagged `$:/tags/MemeLoop/AgentDefinition` use the same shape
as JSON. Older definition formats must be converted outside the CLI before
use; configuration, Wiki and SQLite readers do not migrate them.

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

To control an **already running** Unix daemon, run the CLI as the same OS
user with the same home directory. Both commands accept `--identity <path>`
(the effective identity file, including a worker mode suffix if applicable).
Neither command starts a daemon or creates an identity.

```sh
memeloop device status
memeloop device pair - < signed-invite.json
```

`status` writes one JSON line with `peerId`, absolute `dataDir` and `fileBaseDir`,
and the current `multiaddrs` string array. `pair -` reads a signed UTF-8 invite
from stdin through EOF (64 KiB maximum). Do not put it in argv or logs. Success
writes only six ASCII digits plus LF; keep leading zeros. Local acceptance
does not replace confirmation on the other device. Both commands exit 0 on
success, 3 if no daemon is listening, and another nonzero code on failure
(including bad permissions, unsupported platform, busy pairing or timeout).

The private socket lives under `~/.memeloop/control` (directory 0700, socket
0600); there is no TCP fallback. The home and `.memeloop` directories must
belong to the user and not be writable by others. All processes of that user
are inside the trust boundary. SQLite locks fence the identity path and PeerId
per home. Lock files remain after shutdown but are not held after process
exit. Normal shutdown removes the socket; a subsequent start can reclaim a
refused socket under the lock. Windows retains `start --pair-with-invite-file`.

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
workspace for the file tools. This setting does not sandbox terminal commands.

### Start a command

`terminal-start` is the single launch tool when a terminal manager is registered.
Check `await tools.describe('terminal-start')` in the invoking catalog. This
`run-tool-script` source waits for the result, not just a registration receipt:

```js
export default async ({ tools }) =>
  tools.call("terminal-start", {
    command: "node",
    args: ["--version"],
    background: false,
    timeoutMs: 10000,
  });
```

- Direct execution never splits a command string. Supply literal `args`, including
  `[]` for an executable path containing spaces. For Bash text on a host with Bash,
  use `{ command: 'node --version', shell: 'bash', background: false }` **without**
  `args`. Replace old `terminal.execute` and `bash` calls, including permission rules.
- Only `mode: 'interactive'` and `mode: 'service'` are optional modes. Neither
  controls waiting. `timeoutMs` stops the command on deadline (zero or omitted:
  no deadline). `terminal-follow`'s `maxWaitMs` limits observation only.
- With a task service and an invoking conversation, omitting `background` or
  passing `true` detaches without a normal completion prompt. Use
  `background: { resume: 'Report the exit status.', yield: true }` to request
  a follow-up, or `background-task-on-finish` to join existing tasks. A `taskId` tracks work;
  `terminal-list`, `terminal-follow`, `terminal-get-output`, `terminal-respond`,
  `terminal-signal` and `terminal-cancel` manage sessions in the invoking
  conversation. Use a `sessionId` for session operations, not a `taskId`.
  Without the service, omit `background` or set it to `false`; `resume` is unavailable.

Trusted `createNodeRuntime` instances backed by `SQLiteAgentStorage` can supply
`backgroundTasks`. The daemon calls `restore()` at startup. A saved completion
can settle a task; a live process does not move with the ledger. Only set
`safeToRestart: true` with explicit replay authorization and non-secret arguments.
The CLI excludes shell text, environment overrides, interactive sessions and
commands with active deadlines or idle timeouts from restart descriptions.
Even eligible work requires host checks. Investigate `needsRepair` before
repeating side effects. See [background tasks and recovery](https://memeloop-online.github.io/memeloop/en/workflows)
· [后台任务与恢复](https://memeloop-online.github.io/memeloop/workflows).

### Workspace file tools

Use workspace-relative paths on the executor. The registry provides `file-read`,
`file-write`, `file-edit`, `file-list`, `file-tail`, `file-search` and
`file-find` subject to policy. Use `file-search` to match content and `file-find`
to match paths. Update saved scripts and grants together. `file-*` includes writes.

`file-write` accepts only `{ path, content }`. It writes UTF-8, creates missing
parent directories and **replaces the entire file** if it exists. Files larger
than 16 MiB are read-only through these tools.

`file-read` with `{ path: 'notes.txt', offset: 0, limit: 20 }` shows a bounded
UTF-8 page. For editable files the header is `[notes.txt#A1B2C3D4]` (path plus
eight uppercase hexadecimal digits), followed by `1:…`, `2:…` and so on.
`offset` counts from zero; displayed line numbers count from one.
Use `format: 'json'` for the unbracketed `anchor`, one-based `startLine`, raw
`content` without line numbers, `fileUri` and, if more remains, `nextByteOffset`.
Pass that cursor as `byteOffset` instead of `offset` to continue. Use
`mode: 'reference'` for a link without content.

For a partial change, choose **one** form of `file-edit`:

- `{ path: 'notes.txt', oldString: 'Status: draft', newString: 'Status: reviewed' }`
  replaces exact text, including whitespace. `oldString` must be nonempty.
  It must match once unless you set `replaceAll: true` to replace every occurrence.
- `{ anchor, edits }` targets the file identified by the anchor from
  `file-read` or `file-search`, without a separate `path`.

Run this `run-tool-script` source in a scratch workspace. It creates or
replaces `demo/lines.txt` before editing it:

```js
export default async ({ tools }) => {
  const path = 'demo/lines.txt';
  const content = '1\n2\n3\n4\n5\n6\n7\n8\n';
  await tools.call('file-write', { path, content });
  const page = await tools.call('file-read', { path, format: 'json' });
  if (!page.anchor || page.content !== content) throw Error('Unexpected demo file');
  return tools.call('file-edit', {
    anchor: page.anchor,
    edits: [
      { at: '3-5', text: 'new' },
      { at: '>6', text: 'inserted' },
      { at: '8', text: null },
    ],
  });
};
```

Every locator uses the **original one-based** line numbers. `'N'` selects a
line and `'N-M'` an inclusive range. `null` deletes the selection; `''` leaves
a blank line. `'<N'` inserts before a line, `'>N'` after it and `'>$'` appends.
The entire batch is rejected for overlapping edits, invalid lines or a stale
anchor. If the file changed, check the current lines and anchor before retrying.
The example leaves six lines: `1`, `2`, `new`, `6`, `inserted`, `7`.

`file-search` accepts a directory (normal recursive ripgrep search), a single
file, or a single `.zst` file streamed through Node's Zstandard decoder into
`rg`. No `zstd` executable is required. For example, in `run-tool-script`:

```js
export default async ({ tools }) =>
  tools.call("file-search", {
    path: "events.jsonl.zst",
    pattern: "timeout",
    onlyMatching: true,
    maxColumns: 120,
    maxMatches: 20,
  });
```

`maxMatches` limits output rows across files (default 50). With `format: 'json'`
the result is `{ pattern, path, matches, anchors, count }`. Complete matching
lines from editable text files can supply `file-edit` anchors within the search
budget. `anchors` contains unbracketed `path#hash` strings, at most one per file,
not one per match. Default display shows `[path#hash]` headers. For example:

```js
export default async ({ tools }) => {
  const path = 'notes.txt';
  const { matches, anchors } = await tools.call('file-search', {
    path, pattern: '^Status:', maxMatches: 10, format: 'json',
  });
  const anchor = anchors.find(value => value.startsWith(path + '#')) ?? null;
  if (matches.length && !anchor) return tools.call('file-read', { path, format: 'json' });
  return { matches, anchor };
};
```

`onlyMatching: true` returns just matched text with line numbers; `maxColumns`
previews long lines. Both options suppress anchors, as does searching a `.zst` file.
Search itself limits output to 10,000 rows and 2 MiB combined stdout/stderr;
the tool bridge has a smaller result budget, so request small previews. To limit
access to specific inputs, use a separate read-only root containing only
those files, with both `toolPolicy.allowedTools` and the CLI `tools.allowlist` set
to `[file-search, run-tool-script]`. Do not enable shell tools for this use.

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
