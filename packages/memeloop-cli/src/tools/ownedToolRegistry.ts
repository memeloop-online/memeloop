import type { IToolRegistry, ToolInvocationContext, ToolOperationEffect } from 'memeloop';

export type InvokeEnvironmentTool = (
  invocation: ToolInvocationContext | undefined,
  execute: (invocation?: ToolInvocationContext) => unknown,
) => Promise<unknown>;

/**
 * Canonical registry contract for host tools. Every environment registrar uses
 * an ownership-bound registration and returns the disposer it received from
 * the registry; no registrar falls back to an unowned `registerTool` call.
 */
export interface OwnedToolRegistry {
  /** Optional for older/custom hosts; new registries bind this opt-in to the current registration. */
  setToolScriptAccess?: (id: string, allowed: boolean) => void;
  registerOwnedTool(
    id: string,
    implementation: (parameters: Record<string, unknown>, invocation?: ToolInvocationContext) => unknown,
    parameterSchema?: unknown,
    effect?: ToolOperationEffect,
  ): () => boolean;
}

/** Resolve the owner-aware registry required by Node environment tools. */
export function requireOwnedToolRegistry(
  registry: IToolRegistry,
  scriptAccess: 'trusted' | 'disabled' | 'host',
  invoke?: InvokeEnvironmentTool,
): OwnedToolRegistry {
  const register = registry.registerOwnedTool?.bind(registry);
  if (!register) {
    throw new Error('Node environment tools require an ownership-aware tool registry');
  }
  // Only registrations made through this facade belong to the environment.
  // Never grant access by sweeping the host registry (plugins and replacements).
  return {
    ...(scriptAccess === 'host' && { setToolScriptAccess: registry.setToolScriptAccess?.bind(registry) }),
    registerOwnedTool(id, implementation, schema, effect) {
      const execute = invoke
        ? (parameters: Record<string, unknown>, invocation?: ToolInvocationContext) => invoke(invocation, current => implementation(parameters, current))
        : implementation;
      const dispose = register(id, execute, schema, effect);
      try {
        if (scriptAccess === 'trusted' && schema !== undefined) registry.setToolScriptAccess?.(id, true);
        return dispose;
      } catch (error) {
        dispose();
        throw error;
      }
    },
  };
}

/** Dispose a registrar's registrations in reverse order, preserving all errors. */
export function disposeOwnedToolRegistrations(cleanups: Array<() => boolean>): void {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.reverse()) {
    try {
      cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  cleanups.length = 0;
  if (errors.length > 0) {
    throw new AggregateError(errors, 'Owned tool registration cleanup failed');
  }
}
