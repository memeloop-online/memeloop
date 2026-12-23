import { isContextCompactionSummary } from '../conversation/index.js';
import type { AgentPromptInspectionHost } from '../device-network/agentInspectionRpc.js';
import { prepareAgentExecutionModelRequest } from '../loopAPI/agent-tool-loop/executionModelContext.js';
import type { AgentFrameworkContext } from '../types.js';
import { type CreatePromptPreviewAuditSessionInput, PromptPreviewAuditSessionStore } from './PromptPreviewAuditSessionStore.js';
import type { PromptPreviewAuditDetailRequest, PromptPreviewAuditPageRequest, PromptPreviewAuditReleaseRequest, PromptPreviewPrepareRequest } from './types.js';

const sessionTtlMs = 10 * 60 * 1000;
const requestIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u;

export interface PromptInspectionOptions {
  context(conversationId: string, signal: AbortSignal): AgentFrameworkContext | Promise<AgentFrameworkContext>;
  /** The host applies its conversation access policy before returning a snapshot. */
  recent: {
    get(conversationId: string): CreatePromptPreviewAuditSessionInput | undefined | Promise<CreatePromptPreviewAuditSessionInput | undefined>;
  };
  createId: () => string;
  prepareExecutionModelRequest?: typeof prepareAgentExecutionModelRequest;
  now?: () => number;
}

/** Execution-side owner of bounded preview handles, shared by IPC and device RPC. */
export function createPromptInspectionHost(options: PromptInspectionOptions) {
  const now = options.now ?? Date.now;
  const compile = options.prepareExecutionModelRequest ?? prepareAgentExecutionModelRequest;
  const store = new PromptPreviewAuditSessionStore({ createSessionId: options.createId, createRevision: options.createId, maxSessions: 4 });
  const pending = new Map<string, { conversationId: string; controller: AbortController }>();
  const retained = new Map<string, { conversationId: string; revision: string; accessed: number }>();

  function release(request: PromptPreviewAuditReleaseRequest) {
    store.release(request);
    retained.delete(request.sessionId);
  }
  function sweep() {
    const cutoff = now() - sessionTtlMs;
    for (const [sessionId, entry] of retained) {
      if (entry.accessed < cutoff) release({ sessionId, expectedRevision: entry.revision });
    }
  }
  function getSessionConversationId(sessionId: string, expectedRevision: string) {
    sweep();
    const entry = retained.get(sessionId);
    if (!entry) throw new Error('prompt_preview_session_missing');
    if (entry.revision !== expectedRevision) throw new Error('prompt_preview_revision_stale');
    entry.accessed = now();
    return entry.conversationId;
  }
  async function prepare({ conversationId, requestId, source, inputText }: PromptPreviewPrepareRequest) {
    if (!requestIdPattern.test(requestId) || (source !== undefined && (source !== 'last-request' || inputText !== undefined))) {
      throw new Error('prompt_preview_request_invalid');
    }
    if (!conversationId.trim() || conversationId.length > 512) throw new Error('prompt_preview_conversation_invalid');
    sweep();
    if (pending.has(requestId)) throw new Error('prompt_preview_request_conflict');
    if (pending.size >= 8) throw new Error('prompt_preview_capacity_exceeded');
    const controller = new AbortController();
    const { signal } = controller;
    pending.set(requestId, { conversationId, controller });
    try {
      let data: CreatePromptPreviewAuditSessionInput;
      if (source === 'last-request') {
        const captured = await options.recent.get(conversationId);
        signal.throwIfAborted();
        if (!captured) throw new Error('prompt_preview_last_request_unavailable');
        data = captured;
      } else {
        const context = await options.context(conversationId, signal);
        signal.throwIfAborted();
        const { prepared, messages } = await compile(context, {
          conversationId,
          signal,
          stream: true,
          ...(inputText === undefined ? {} : { inputText }),
        });
        signal.throwIfAborted();
        data = { request: prepared.request, provenance: prepared.provenance, compactionSummaryCount: messages.filter(isContextCompactionSummary).length };
      }
      const execution = store.createSession(data);
      retained.set(execution.sessionId, { revision: execution.revision, conversationId, accessed: now() });
      return execution;
    } finally {
      if (pending.get(requestId)?.controller === controller) pending.delete(requestId);
    }
  }
  function clear(conversationId?: string) {
    for (const [id, operation] of pending) {
      if (conversationId !== undefined && operation.conversationId !== conversationId) continue;
      pending.delete(id);
      operation.controller.abort();
    }
    for (const [sessionId, entry] of retained) {
      if (conversationId === undefined || entry.conversationId === conversationId) release({ sessionId, expectedRevision: entry.revision });
    }
  }
  return {
    prepare,
    getSessionConversationId,
    getAuditPage(request: PromptPreviewAuditPageRequest) {
      getSessionConversationId(request.sessionId, request.expectedRevision);
      return store.getPage(request);
    },
    getAuditDetail(request: PromptPreviewAuditDetailRequest) {
      getSessionConversationId(request.sessionId, request.expectedRevision);
      return store.getDetail(request);
    },
    release,
    cancel({ requestId, conversationId }: { requestId: string; conversationId?: string }) {
      if (!requestIdPattern.test(requestId)) throw new Error('prompt_preview_request_invalid');
      const operation = pending.get(requestId);
      if (!operation) return;
      if (conversationId !== undefined && operation.conversationId !== conversationId) throw new Error('prompt_preview_conversation_mismatch');
      pending.delete(requestId);
      operation.controller.abort();
    },
    clear,
    dispose: () => {
      clear();
    },
  } satisfies AgentPromptInspectionHost & {
    clear(conversationId?: string): void;
    dispose(): void;
  };
}
