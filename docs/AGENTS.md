# Agent definitions and delegation profiles

For subagent orchestration, use the [workflow tool catalog](WORKFLOWS.md#choose-the-right-tool-surface). Distinguish a portable preset from the local resources that run it:

- A **Persona** supplies an identity, a `workflow` for executable presets and optional [prompt trees and settings](WORKFLOWS.md#what-belongs-in-a-persona).
- An **agent definition** (`AgentDefinition`) is that same Persona with optional host fields such as `modelConfig`, `toolPolicy` and `workflowInputs`. The host resolves the definition by ID, without copying the preset into a second record.
- A **delegation profile** (`AgentProfile`) extends `AgentDefinition` directly. It adds a required `type`, required `permissions` and optional searchable `role` metadata for `task`. Keep the instructions in `contributions.prompts` on that same object.

## Built-in delegation profiles

| Profile ID           | Type        | Purpose                                  | Default Permissions                     |
| -------------------- | ----------- | ---------------------------------------- | --------------------------------------- |
| `memeloop:build`     | `build`     | Execute tasks, edit files, run commands  | `allow`                                 |
| `memeloop:plan`      | `plan`      | Analyze requirements and decompose tasks | `deny` plus read/search allow rules     |
| `memeloop:explore`   | `explore`   | Fast codebase search and discovery       | `deny` plus read/search/LSP allow rules |
| `memeloop:oracle`    | `oracle`    | Architecture analysis and review         | `deny` plus read/search/LSP allow rules |
| `memeloop:librarian` | `librarian` | External documentation lookup            | `deny` plus read/search/web allow rules |

## Agent Profile Registry

Use `AgentProfileRegistry` when you need to customize local delegation profiles.

```typescript
import { AgentProfileRegistry, type AgentProfile } from "memeloop";

// Create one registry per runtime/host ownership domain.
const registry = new AgentProfileRegistry();

const reviewer: AgentProfile = {
  id: "myteam:reviewer",
  name: "Code Reviewer",
  description: "Security-focused code reviewer",
  workflow: { kind: "builtin", id: "builtin:agent-tool-loop/default" },
  contributions: {
    prompts: [{ id: "system", role: "system", text: "Review code for security, correctness, and maintainability." }],
  },
  type: "oracle",
  permissions: {
    default: "deny",
    rules: [
      { pattern: "file.read", action: "allow" },
      { pattern: "file.search", action: "allow" },
      { pattern: "grep.search", action: "allow" },
      { pattern: "lsp.*", action: "allow" },
    ],
  },
};

export const unregisterReviewer = registry.registerAgentProfile(reviewer);
export const agentProfiles = registry;
```

Supply `agentProfiles` to the runtime's `WorkflowContext`. Inspect a registration with `agentProfiles.getAgentProfile("myteam:reviewer")` and call `unregisterReviewer()` on teardown. Registration rejects cycles, accessors, exotic objects, oversized values, invalid permission actions and unknown fields before retaining a detached snapshot.

For a plugin-owned `task` role, declare the ID in `manifest.exports.agentProfiles` and call `api.registerAgentProfile(reviewer)`. The host supplies `apiOptions.agentProfileRegistry`. To offer a Persona without registering a delegation role, use [the Persona plugin API](PLUGINS.md#register-a-persona).

## Task Delegation

The built-in `task` tool resolves `arguments.agent` through the explicit `context.agentProfiles` instance. It fails closed when the runtime has not supplied that registry; there is no process-global fallback.

For example, call `task` with `{ agent: "myteam:reviewer", prompt: "Review the changes to the upload handler" }`. Here `prompt` is the task for this call, not a field of the registered profile. On success, the result includes the delegated `conversationId`, `agentId`, and a structured `detailRef` of type `agent-run`.

Setting `background: true` returns immediately with a `taskId` while retaining the same runtime-scoped profile resolution.

The local runner applies the selected profile's rules through `agentToolLoop.toolPermissions.perAgent[profile.id]`. This policy cannot install a missing capability or re-enable an ID excluded by the host's `toolPolicy.disabledTools`.

## Runtime Permissions

Tool permissions are layered from broadest to narrowest:

1. `toolPermissions.default`
2. `toolPermissions.perAgent[profileId]`
3. persisted user/session permissions
4. `toolPermissions.rules`

The [tool permission gate](../packages/memeloop/src/loopAPI/agent-tool-loop/toolUseGate.ts) matches exact names and wildcard patterns such as `file.*` and `lsp.*`.

## Source Map

- Agent profile registry: `packages/memeloop/src/agent/agentProfileRegistry.ts`
- Built-in profiles: `packages/memeloop/src/agent/agentProfiles.ts`
- Serializable agent types: `packages/memeloop/src/agent/types.ts`
- Workflow selection: [workflow execution](WORKFLOWS.md)
- Task delegation tool: `packages/memeloop/src/tools/builtins/task.ts`
- Host integration boundary: [host integration](HOST_INTEGRATION.md)
