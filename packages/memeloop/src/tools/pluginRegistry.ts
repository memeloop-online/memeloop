import type { ToolPolicy } from '../promptUtilities/types.js';
import type { WorkflowContext } from '../types.js';
import { disabledToolNames, isToolDisabled, type ToolHookBinding, toolHookBinding } from './toolPolicy.js';
import type { HookSlot, PromptConcatHooks, PromptConcatTool, TapAsyncHandler } from './types.js';

/** Run taps in registration order, stopping on the first error. */
export function createHookSlot<TContext = unknown>(): HookSlot<TContext> {
  const handlers: TapAsyncHandler<TContext>[] = [];
  return {
    tapAsync(_name, function_) {
      handlers.push(function_);
    },
    async promise(context) {
      for (const handler of handlers) {
        await new Promise<void>((resolve, reject) => {
          const result = handler(context, error => {
            if (error == null) resolve();
            else reject(error);
          });
          // An async tap can reject before calling back. Only the callback signals success.
          if (result !== undefined) void Promise.resolve(result).catch(reject);
        });
      }
    },
  };
}

export function createWorkflowHooks(): PromptConcatHooks {
  return {
    processPrompts: createHookSlot(),
    finalizePrompts: createHookSlot(),
    postProcess: createHookSlot(),
    userMessageReceived: createHookSlot(),
    agentStatusChanged: createHookSlot(),
    toolExecuted: createHookSlot(),
    responseUpdate: createHookSlot(),
    responseComplete: createHookSlot(),
  };
}

export async function runProcessPromptsHooks<TContext>(
  _hooks: PromptConcatHooks,
  context: TContext,
): Promise<TContext> {
  await _hooks.processPrompts.promise(context);
  return context;
}

export async function runResponseCompleteHooks(
  hooks: PromptConcatHooks,
  context: unknown,
): Promise<void> {
  await hooks.responseComplete.promise(context);
}

export async function runPostProcessHooks(
  hooks: PromptConcatHooks,
  context: unknown,
): Promise<void> {
  await hooks.postProcess.promise(context);
}

export async function runToolExecutedHooks(
  hooks: PromptConcatHooks,
  context: unknown,
): Promise<void> {
  await hooks.toolExecuted.promise(context);
}

/** Resolve the prompt-plugin registry owned by this runtime. */
export function resolvePromptPluginMap(context: {
  promptPlugins?: Map<string, PromptConcatTool>;
  tools?: { getPromptPlugins?: () => Map<string, PromptConcatTool> };
}): Map<string, PromptConcatTool> {
  if (context.promptPlugins) return context.promptPlugins;
  const fromTools = context.tools?.getPromptPlugins?.();
  if (fromTools) return fromTools;
  throw new PromptPluginRegistryRequiredError();
}

export class PromptPluginRegistryRequiredError extends Error {
  readonly code = 'PROMPT_PLUGIN_REGISTRY_REQUIRED' as const;

  constructor() {
    super('Prompt plugins require a runtime-scoped registry');
    this.name = 'PromptPluginRegistryRequiredError';
  }
}

export class PromptPluginNotFoundError extends Error {
  readonly code = 'PROMPT_PLUGIN_NOT_FOUND' as const;

  constructor(readonly toolId: string) {
    super(`Configured prompt plugin is not registered: ${toolId}`);
    this.name = 'PromptPluginNotFoundError';
  }
}

export async function createHooksWithPlugins(
  policy: ToolPolicy | undefined,
  options: { pluginRegistry: Map<string, PromptConcatTool> } | Pick<WorkflowContext, 'tools' | 'promptPlugins'>,
): Promise<{
  hooks: PromptConcatHooks;
  pluginConfigs: ToolHookBinding[];
}> {
  const hooks = createWorkflowHooks();
  const pluginConfigs: ToolHookBinding[] = [];
  const disabled = disabledToolNames(policy, 'tools' in options ? options.tools : undefined);
  let registry: Map<string, PromptConcatTool> | undefined;
  for (const toolId of Object.keys(policy?.options ?? {})) {
    if (isToolDisabled(disabled, toolId)) continue;
    const binding = toolHookBinding(policy, toolId)!;
    registry ??= 'pluginRegistry' in options ? options.pluginRegistry : resolvePromptPluginMap(options);
    const plugin = registry.get(toolId);
    if (!plugin) {
      if (binding.optional === true) continue;
      throw new PromptPluginNotFoundError(toolId);
    }
    if (typeof plugin !== 'function') throw new TypeError(`Prompt plugin is not callable: ${toolId}`);
    plugin(hooks);
    pluginConfigs.push(binding);
  }
  return { hooks, pluginConfigs };
}
