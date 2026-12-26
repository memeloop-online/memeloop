# Runtime lifecycle hooks

Use the runtime's `HookRegistry` to observe turns or gate tools. For prompt assembly and configured tool handlers see [plugins](PLUGINS.md). For a contribution point declared and called by a specific MJS workflow see [Wiki handlers](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki-contributions.md) · [中文](../website/docs/wiki-contributions.md). Registering one kind does not subscribe to the others.

## Hook Types

| Hook Type          | Trigger Point                               | Typical Use                                 |
| ------------------ | ------------------------------------------- | ------------------------------------------- |
| `AgentStart`       | When the workflow starts a turn             | logging, metrics, setup                     |
| `UserPromptSubmit` | When the workflow receives a user prompt    | routing, validation, auditing               |
| `PreToolUse`       | Before a tool call executes                 | denial, approval requests, argument changes |
| `PostToolUse`      | After a tool call completes                 | logging, result inspection, side effects    |
| `AgentStop`        | When the agent completes, errors or cancels | cleanup, notifications                      |

## API

Register handlers before passing `hooks` in `WorkflowContext` to `createMemeLoopRuntime`. The factory forks a supplied `HookRegistry`. The following example exercises the original registry with a host-provided `context`.

```typescript
import { HookRegistry, type HookContext, type HookResult } from "memeloop";

const hooks = new HookRegistry();
const dispose = hooks.registerOwnedHook(
  "PreToolUse",
  async (_context: HookContext, data): Promise<HookResult> => {
    if (data.toolId === "terminal.start") {
      return { allowed: true, permissionAction: "ask" };
    }
    return { allowed: true };
  },
  "ask-before-command",
);

export async function checkCommand(context: HookContext) {
  return hooks.executeHooks("PreToolUse", context, {
    toolId: "terminal.start",
    parameters: { command: "node", args: ["--version"], background: false },
    conversationId: "c1",
  });
}

export { dispose };
```

This example exercises the hook, not the command. A permission request goes through the host's approval flow. The conversational `ask-question` tool collects an answer; it cannot approve a command. For a detached call, `PostToolUse` observes registration, not the later process exit.

Hooks run in registration order. `{ allowed: false }` ends that handler chain. The caller decides its effect: `PreToolUse` can block one tool, while `PostToolUse` observes an already completed operation. `modified` values feed later handlers. `PreToolUse` also supports `permissionAction` (`allow`, `ask`, `deny`). Neither an `allow` decision nor a user approval overrides the [host's tool exclusions](WORKFLOWS.md#store-the-definition-and-expose-only-the-persona).

## Source Map

- Hook types: `packages/memeloop/src/loopAPI/hooks/types.ts`
- Hook registry: `packages/memeloop/src/loopAPI/hooks/registry.ts`
- Tool permissions: `packages/memeloop/src/loopAPI/agent-tool-loop/toolUseGate.ts`
- Tool results: `packages/memeloop/src/loopAPI/agent-tool-loop/toolCallRunner.ts`
- Turn lifecycle: `packages/memeloop/src/loopAPI/agent-tool-loop/turnPrimitives.ts`
