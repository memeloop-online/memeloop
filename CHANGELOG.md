# Changelog

## Core 0.5.0 and companion packages 0.4.0

- `memeloop@0.5.0`: `getBuiltinPersonas()` returns editable trees with stable node IDs. Workflows can arrange named `persona:` slots alongside the main tree, inspect `ctx.persona`, and use declared settings without importing host-specific tool permissions. Existing stored definitions can be converted with `toPersona()` and `toStoredPersona()`.
- Direct and orchestrating workflows share script operations for running child agents. `submitArtifact` publishes attachment references, not the underlying bytes, in conversation sync.
- `@memeloop/libp2p@0.4.0`: Paired peers can request artifact data on demand. Hosts must authorize access to the conversation and the referenced artifact before serving bytes.
- `@memeloop/react-ui@0.4.0`: Web and native chat support attachment-only replies and on-demand previews. The prompt tree editor is available on both platforms.
- `memeloop-cli@0.4.0`: Trusted SQLite-backed workers can import local files for `submitArtifact`.

**Upgrade together:** Both libp2p and React UI now require `memeloop@^0.5.0` as a peer. The CLI depends on `memeloop@^0.5.0` and `@memeloop/libp2p@^0.4.0` and requires Node.js 24 or newer. `@memeloop/protocol` is not part of this release.
