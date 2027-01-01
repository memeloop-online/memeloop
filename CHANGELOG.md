# Changelog

## Core 0.11.0 — paired conversation workspaces (breaking, unreleased)

Upgrade `memeloop@0.11.0`, `memeloop-cli@0.10.0`, `@memeloop/react-ui@0.8.0`, `@memeloop/tiddlywiki@0.5.0`, `@memeloop/ai-sdk@0.2.0`, `@memeloop/libp2p@0.6.5` and `@memeloop/protocol@0.5.0` together. ACP and MCP stay at 0.1.0.

- Replace `conversationIdentityTool` with `conversationGetTool` and `conversationUpdateTool` (`conversation-get` / `conversation-update`). Hosts persist the settings. Omit unchanged fields; `null` clears a folder or Wiki default. Read before replacing `resources`; use `[]` to clear attachments. Preserve each reference's `nodeId`.
- Update both peers before using paired tools. Keep authorization on the serving host; do not substitute a local folder or Wiki when a remote peer is unavailable.
- Scripts calling `terminal-start` in the foreground now receive a receipt. Read `summary` for display or `exitCode`, `stdout`, `stderr` and `sessionId` for processing. Background jobs still return `taskId`.
- Import `wikiWebRpc`, `WikiWebRequest` and `WikiWebResponse` from `@memeloop/tiddlywiki/web` on mobile and in browsers. Node hosts can import the same contract and server helpers from `/node`. Native UI now exports `useWikiTextPreview` and `WikiTextRenderer`.
- CLI hosts no longer ship the etcd quorum store, worker gateway, deployment controllers or the remote orchestration HTTP handler. Migrate local execution to `createNodeRuntime` and `SQLiteControlStore`. Protocol clients that still need an HTTP endpoint must supply one; stay on the previous package set if you depend on the removed controllers.

## Core 0.9.0 — workflow handoffs and live tool discovery (breaking)

Upgrade `memeloop@0.9.0`, `@memeloop/tiddlywiki@0.3.0`, `memeloop-cli@0.8.0`, `@memeloop/libp2p@0.6.2`, `@memeloop/protocol@0.4.1` and `@memeloop/react-ui@0.7.1` together.

- Use `tools.tree()` and `tools.search()` instead of `tools.list()`. Live Wiki tools participate in the same discovery, description and invocation path.
- The selected workflow owns the handoff policy. The default MJS can retain recent tool batches, use a small model for manual summaries or resume from a verified Wiki entry. Nested script traces and timeline copies of prior summaries are not replayed.
- CLI registration preserves per-route context limits. File edits use anchors from `file-read`; review scripts relying on the old revision or overwrite parameters. Stopping the model registrar now cancels its heartbeat timer.

## Core 0.7.0 — background tasks and tool contracts (breaking)

Upgrade `memeloop@0.7.0`, `@memeloop/libp2p@0.6.0`, `@memeloop/react-ui@0.6.0`, `@memeloop/protocol@0.4.0` and `memeloop-cli@0.6.0` together.

- Core: track background work separately from the conversation that started it. Use the task ID for task operations and the owning execution node for device RPC. A request to stop a task is not proof that it stopped.
- Tools: use `runChildAgent` for child-agent delegation. Review saved tool names, permissions and workflow calls that still refer to `spawnAgent` or `spawn-agent` before enabling the new tools.
- CLI: terminal work uses managed processes. File tools share workspace path handling and file revision checks. Review integrations that rely on process-relative paths or implicit overwrites.
- React UI: web and native hosts can present background task state. Connect the task client to the trusted execution node; do not assume older peers implement the task RPC.
- Both React UI and libp2p require `memeloop@^0.7.0` as a peer. The CLI depends on `memeloop@^0.7.0` and `@memeloop/libp2p@^0.6.0`. The protocol package pins `memeloop@0.7.0`.

## Core 0.6.0 — native Personas (breaking)

Upgrade `memeloop@0.6.0`, `@memeloop/libp2p@0.5.0`, `@memeloop/react-ui@0.5.0`, `@memeloop/protocol@0.3.0` and `memeloop-cli@0.5.0` together.

- Store `workflow` and `contributions` directly. A Persona contains editable prompt trees and workflow settings, not host permissions. Convert existing profiles and databases offline before upgrading; there is no legacy reader.
- Workflows arrange prompt trees with `promptTemplate`. Tools register schemas with `registerModelTool` instead of injecting prompt fragments. Put tool settings directly in `toolPolicy.options[toolId]`, for example `{ wikiSearch: { sourceType: 'wiki' } }`.
- Call `ctx.tools.call('runChildAgent', { profileId, prompt })` for child workflows. Wiki workflows use `$:/tags/AI/Workflow` and `ai-workflow: mjs@1`.

## Core 0.5.0 and companion packages 0.4.0

- `memeloop@0.5.0`: `getBuiltinPersonas()` returns editable trees with stable node IDs. Workflows can arrange named `persona:` slots alongside the main tree, inspect `ctx.persona`, and use declared settings without importing host-specific tool permissions. The storage adapter from this release was removed in 0.6.0.
- Direct and orchestrating workflows share script operations for running child agents. `submitArtifact` publishes attachment references, not the underlying bytes, in conversation sync.
- `@memeloop/libp2p@0.4.0`: Paired peers can request artifact data on demand. Hosts must authorize access to the conversation and the referenced artifact before serving bytes.
- `@memeloop/react-ui@0.4.0`: Web and native chat support attachment-only replies and on-demand previews. The prompt tree editor is available on both platforms.
- `memeloop-cli@0.4.0`: Trusted SQLite-backed workers can import local files for `submitArtifact`.

**Upgrade together:** Both libp2p and React UI now require `memeloop@^0.5.0` as a peer. The CLI depends on `memeloop@^0.5.0` and `@memeloop/libp2p@^0.4.0` and requires Node.js 24 or newer. `@memeloop/protocol` is not part of this release.
