import { createHash, randomUUID } from 'node:crypto';

import {
  createGatewayMediatedLLMProvider,
  createModelProviderDriverFromLLMProvider,
  MODEL_CLASS_API_VERSION,
  MODEL_CLASS_KIND,
  type ModelAccessHandleBudget,
  type ModelGatewayExecutor,
  type ResolvedAgentModelRoute,
} from 'memeloop';
import type { NodeModelGateway } from '../orchestration/nodeModelGateway.js';

/**
 * Borrowed routes exist only while the corresponding gateway call is live.
 * Never register them as local endpoints, even when provider/model IDs collide.
 */
export function createPeerModelGateway(local: ModelGatewayExecutor) {
  const active = new Map<string, ModelGatewayExecutor>();
  const executor: ModelGatewayExecutor = {
    ...local,
    generate(request) {
      request.signal?.throwIfAborted();
      const peer = active.get(request.callId);
      if (request.callId.startsWith('peer-model:') && !peer) throw new Error('peer_model_call_not_active');
      return (peer ?? local).generate(request);
    },
    async cancel(callId) {
      await (active.get(callId) ?? local).cancel?.(callId);
    },
  };

  function bind(route: ResolvedAgentModelRoute, gateway: NodeModelGateway, budget?: ModelAccessHandleBudget): ResolvedAgentModelRoute {
    const { ownerPeerId, providerId, modelId, wireModelId, apiMode } = route;
    if (!ownerPeerId || !route.remote) throw new Error('peer_model_owner_required');
    const { bindRun, ...resolved } = route;
    if (bindRun) {
      // Install the actual run-bound transport *inside* the gateway, never bypass its budgets or cancellation.
      return { ...route, bindRun: run => bind({ ...resolved, provider: bindRun(run) }, gateway, budget).provider };
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([ownerPeerId, providerId, modelId, wireModelId, apiMode])).digest('hex');
    const modelClassName = `peer-${fingerprint}`;
    const driver = createModelProviderDriverFromLLMProvider(route.provider, {
      models: [],
      routes: [{ modelClassName, providerId, logicalModelId: modelId, wireModelId, apiMode }],
    });
    const provider = createGatewayMediatedLLMProvider({
      name: providerId,
      modelId,
      modelClassRef: { apiVersion: MODEL_CLASS_API_VERSION, kind: MODEL_CLASS_KIND, name: modelClassName },
      broker: gateway.broker,
      budget,
      callIdForRequest: () => `peer-model:${randomUUID()}`,
      gateway: {
        ...gateway.gateway,
        async *generate(request) {
          active.set(request.callId, driver);
          try {
            yield* gateway.gateway.generate(request);
          } finally {
            active.delete(request.callId);
          }
        },
      },
    });
    return {
      ...route,
      provider: {
        ...provider,
        chat(request) {
          if (request.providerId !== providerId || request.logicalModelId !== modelId || request.wireModelId !== wireModelId || request.apiMode !== apiMode) {
            throw new Error('peer_model_request_route_mismatch');
          }
          return provider.chat(request);
        },
      },
    };
  }
  return { executor, bind };
}
