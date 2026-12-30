# @memeloop/acp

Node 24+, ESM, official ACP SDK. This is a stdio transport, not an LLM provider.

## Delegate

Install `@agentclientprotocol/codex-acp@2.18.0` in the invoking project or beside the CLI, or provide a native `codex-acp` on PATH. The adapter starts Codex; `codex app-server` is not an ACP executable. On Windows the npm entry is run with Node, not a shell or `npx`. Use only trusted install locations and projects.

    memeloop acp run --agent codex --prompt "Explain this workspace" --json
    memeloop acp run --agent codex --resume SESSION_ID --prompt "Summarize"
    memeloop acp run --agent node --arg /absolute/path/to/agent.mjs --prompt "Hello"

`--json` emits NDJSON session identifiers, updates and the final stop reason. The CLI denies permission requests. A configured adapter can still use its own account, invoke tools and incur costs. Default child environment includes OS paths, locale, CODEX_HOME and CODEX_PATH, not arbitrary application variables or API keys. This is not a sandbox.

    import { codexAgent, createAcpDelegate } from "@memeloop/acp/client";
    const delegate = createAcpDelegate({ ...codexAgent(), onUpdate: e => console.error(e.update) });
    const { sessionId, stopReason } = await delegate("Explain this workspace");

Bind command, arguments, cwd and permissions in trusted host code, never from model output. `delegate(text, signal?, resumeId?)` closes after each turn. For persistent sessions use `connectAgent(options)`, `start()` or `resume(id)`, `prompt(id, text, signal?)`, and `await close()` in finally. Explicit `env` replaces the default. Permission callbacks return an offered option ID; failures deny. A cancellation timeout closes the shared connection.

## Serve

`memeloop acp` serves text sessions using the configured local MemeLoop runtime in the launch workspace. Only trusted local clients should connect. Resume is limited to stored ACP conversations. Client MCP servers are not enabled. For an independent host use `serveAgent({ start, resume?, prompt })` from `@memeloop/acp/agent`. Honor `turn.signal`, await `turn.update()` and `turn.permission()`, and reserve stdout for protocol output.

## Checks

Run `npm test` in this package for SDK stdio fixtures. After building, with the optional adapter installed, run `node test/codex-smoke.mjs I:/Temp` for a real Codex turn against a canned localhost Responses SSE endpoint with a disposable home and dummy bearer token. Append the path to an ACP-enabled CLI JS entry to also exercise `acp run --agent codex --json` and `--resume`.
