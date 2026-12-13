import { assertAgentDeviceRpcRequest, assertAgentDeviceRpcRequestEnvelope, isAgentDeviceRpcMethod } from './agentDeviceRpc.js';
import type { DeviceRpcMethodRegistration } from './types.js';

/** Validate before dialing or dispatching. Host registrations cannot override built-in Agent contracts. */
export function assertDeviceRpcRequest(method: string, parameters: unknown, registrations: readonly DeviceRpcMethodRegistration[] = []): void {
  if (isAgentDeviceRpcMethod(method)) {
    assertAgentDeviceRpcRequest(method, parameters);
    return;
  }
  const registration = registrations.find(entry => entry.method === method);
  if (!registration) throw new Error('rpc_method_not_found:' + method);
  assertAgentDeviceRpcRequestEnvelope(parameters);
  registration.assertParameters(parameters);
}
