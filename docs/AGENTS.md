# Agent definitions and delegation profiles

For subagent orchestration, use the [workflow tool catalog](WORKFLOWS.md). Three kinds of data serve different purposes:

- **Agent definitions** are serializable descriptions of available agents (`AgentDefinition`). They are loaded from built-in prompt JSON files, node YAML, or remote node RPC.
- **Personas** (`Persona`) are portable presets. `getBuiltinPersonas()` returns editable copies. Each selects a workflow with `scriptReference` and supplies prompt trees and settings in `contributions`. The [workflow](WORKFLOWS.md) decides how to use them. Neither the instructions nor the settings grant tool access.
- **Delegation profiles** (`AgentProfile`) are runtime-scoped presets for `task`. They define an id, prompt, optional model override and tool permission rules. These IDs are not a list of installed workflow modules.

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

const profiles = registry.listAgentProfiles();
const build = registry.getAgentProfile("memeloop:build");
const readOnly = registry.listAgentProfilesByType("plan");

const reviewer: AgentProfile = {
  id: "myteam:reviewer",
  name: "Code Reviewer",
  type: "oracle",
  prompt: "Review code for security, correctness, and maintainability.",
  permissions: {
    default: "deny",
    rules: [
      { pattern: "file.read", action: "allow" },
      { pattern: "file.search", action: "allow" },
      { pattern: "grep.search", action: "allow" },
      { pattern: "lsp.*", action: "allow" },
    ],
  },
  protocolDef: {
    id: "myteam:reviewer",
    name: "Code Reviewer",
    description: "Security-focused code reviewer",
    systemPrompt: "Review code for security, correctness, and maintainability.",
    tools: [],
    version: "1.0.0",
  },
};

const unregisterReviewer = registry.registerAgentProfile(reviewer);

// Pass this same instance as runtime context.agentProfiles. Release only the
// registration owned by this integration when it unloads.
unregisterReviewer();
registry.reset(); // host shutdown/test reset; restores built-ins
```

Registration applies a strict, bounded plain-data schema. It rejects cycles, accessors, exotic objects, oversized values, invalid permission actions, and unknown fields before retaining a detached snapshot.

Trusted executable runtime plugins may register profiles through `PluginAPI.registerAgentProfile` when the host supplies `agentProfileRegistry` in `PluginLoader.apiOptions`. The loader owns that registration and removes it on unload. Plugin JavaScript still executes with the host process's authority; this ownership boundary provides collision isolation and lifecycle cleanup, not a security sandbox. Only load allowlisted, trusted plugin code.

## Task Delegation

The built-in `task` tool resolves `arguments.agent` through the explicit `context.agentProfiles` instance. It fails closed when the runtime has not supplied that registry; there is no process-global fallback.

A task-tool call uses an input such as `{ agent: "memeloop:explore", prompt: "Find callers of createMemeLoopRuntime" }`. On success, the result includes the delegated `conversationId`, `agentId`, and a structured `detailRef` of type `agent-run`.

Setting `background: true` returns immediately with a `taskId` while retaining the same runtime-scoped profile resolution.

The local runner applies the selected profile's rules through `agentToolLoop.toolPermissions.perAgent[profile.id]`. This policy controls use of tools that exist on the host; it cannot install a missing capability.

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
