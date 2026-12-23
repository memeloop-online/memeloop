# Hooks System

For the refactoring plan see [Wiki contributions and workflow hooks](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki-contributions.md) ([中文](../website/docs/wiki-contributions.md)). This page covers the current host API.

MemeLoop has two hook surfaces:

- **Agent loop lifecycle hooks** in `packages/memeloop/src/loopAPI/hooks`. Each runtime has its own registry. The agent loop invokes these hooks at turn and tool boundaries.
- **Prompt plugin hooks** in `packages/memeloop/src/tools/pluginRegistry.ts`. These support `defineTool` and `agentFrameworkConfig.plugins` during prompt assembly and response handling.

This document describes the agent loop lifecycle hooks.

## Hook Types

| Hook Type          | Trigger Point                                                     | Typical Use                              |
| ------------------ | ----------------------------------------------------------------- | ---------------------------------------- |
| `AgentStart`       | When `AgentToolLoop` begins a run                                 | logging, metrics, setup                  |
| `UserPromptSubmit` | When a user prompt enters the loop                                | routing, validation, auditing            |
| `PreToolUse`       | Before a tool call executes                                       | permission override, argument mutation   |
| `PostToolUse`      | After a tool call completes                                       | logging, result inspection, side effects |
| `AgentStop`        | When the agent completes, errors or cancels                       | cleanup, notifications                   |

## API

Register handlers before passing `hooks` in the framework context to `createMemeLoopRuntime`. The factory forks a supplied `HookRegistry`. The following standalone example exercises the original registry with a host-provided `context`.

```typescript
import { HookRegistry, type HookContext, type HookResult } from "memeloop";

const hooks = new HookRegistry();
const dispose = hooks.registerOwnedHook(
  "PreToolUse",
  async (_context: HookContext, data): Promise<HookResult> => {
    if (data.toolId === "terminal.rm") {
      return { allowed: true, permissionAction: "ask" };
    }
    return { allowed: true };
  },
  "ask-before-rm",
);

const result = await hooks.executeHooks("PreToolUse", context, {
  toolId: "terminal.rm",
  parameters: { path: "example.tmp" },
  conversationId: "c1",
});

dispose();
```

Hooks run in registration order. `{ allowed: false }` ends that handler chain. The caller decides its effect: `PreToolUse` can block one tool, while `PostToolUse` observes an already completed operation. `modified` values feed later handlers. `PreToolUse` also supports `permissionAction` (`allow`, `ask`, `deny`).

## Source Map

- Hook types: `packages/memeloop/src/loopAPI/hooks/types.ts`
- Hook registry: `packages/memeloop/src/loopAPI/hooks/registry.ts`
- Tool permissions: `packages/memeloop/src/loopAPI/agent-tool-loop/toolUseGate.ts`
- Tool results: `packages/memeloop/src/loopAPI/agent-tool-loop/toolCallRunner.ts`
- Turn lifecycle: `packages/memeloop/src/loopAPI/agent-tool-loop/turnPrimitives.ts`
