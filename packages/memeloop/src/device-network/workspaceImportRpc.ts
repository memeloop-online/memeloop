import type { DeviceRpcMethodRegistration } from './types.js';

export const WORKSPACE_IMPORT_RPC_METHODS = {
  list: 'tidgi.workspaces.list',
  getImportData: 'tidgi.workspaces.getImportData',
} as const;

/** Existing QR import payloads travel unchanged; only this request contract is shared. */
export function parseWorkspaceImportRpcParameters(method: string, value: unknown): { version: 1; workspaceId?: string } {
  if (method !== WORKSPACE_IMPORT_RPC_METHODS.list && method !== WORKSPACE_IMPORT_RPC_METHODS.getImportData) throw new Error('rpc_method_not_found:' + method);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('workspace_rpc_invalid_request');
  const parameters = value as Record<string, unknown>;
  const allowed = method === WORKSPACE_IMPORT_RPC_METHODS.list ? ['version'] : ['version', 'workspaceId'];
  if (parameters.version !== 1 || Object.keys(parameters).some(key => !allowed.includes(key))) throw new Error('workspace_rpc_invalid_request');
  if (method === WORKSPACE_IMPORT_RPC_METHODS.getImportData && (typeof parameters.workspaceId !== 'string' || !parameters.workspaceId.trim())) {
    throw new Error('workspace_rpc_invalid_request');
  }
  return parameters as { version: 1; workspaceId?: string };
}

export const WORKSPACE_IMPORT_RPC_REGISTRATIONS: readonly DeviceRpcMethodRegistration[] = Object.values(WORKSPACE_IMPORT_RPC_METHODS).map(method => ({
  method,
  assertParameters: parameters => {
    parseWorkspaceImportRpcParameters(method, parameters);
  },
}));
