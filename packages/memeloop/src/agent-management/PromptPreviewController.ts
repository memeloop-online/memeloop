/**
 * PromptPreviewController — headless controller for generating prompt previews.
 *
 * Manages preview dialog state, progress tracking, and result accumulation.
 *
 * No React, DOM, Electron, MUI, Zustand, or RxJS dependency.
 */

import type { AgentDeviceRpcClient } from '../device-network/agentDeviceRpcClient.js';
import type { AgentFrameworkConfig } from '../promptUtilities/types.js';
import {
  assertPromptPreviewAuditDetailChunk,
  assertPromptPreviewAuditDetailRequest,
  assertPromptPreviewAuditPage,
  assertPromptPreviewAuditPageRequest,
  assertPromptPreviewPreparedExecution,
  PromptPreviewAuditError,
} from './PromptPreviewAudit.js';
import type {
  PromptPreviewAuditDetailChunk,
  PromptPreviewAuditDetailRequest,
  PromptPreviewAuditPage,
  PromptPreviewAuditPageRequest,
  PromptPreviewClient,
  PromptPreviewDialogState,
  PromptPreviewPreparedExecution,
  PromptPreviewResult,
} from './types.js';

/** Listener for preview dialog state changes. */
export type PreviewDialogListener = (state: PromptPreviewDialogState) => void;

/** The preparation and its page reader must belong to the same executor. */
export interface PromptPreviewEndpoint {
  previewClient: PromptPreviewClient;
  /**
   * Atomically load persistent bounded context and prepare its exact model
   * request under one route fence. Hosts should delegate to
   * `prepareAgentExecutionModelRequest`.
   */
  prepareExecutionModelRequest(
    conversationId: string,
    agentFrameworkConfig: AgentFrameworkConfig,
    options: { inputText?: string; signal: AbortSignal; source?: 'last-request' },
  ): Promise<PromptPreviewPreparedExecution>;
}

/** Options for creating a PromptPreviewController. */
export interface PromptPreviewControllerOptions extends PromptPreviewEndpoint {
  /** Resolve once per preparation. Only an explicitly local conversation uses the default endpoint. */
  resolveExecutor?: (conversationId: string, signal: AbortSignal) => Promise<PromptPreviewEndpoint | undefined>;
  /** Receives bounded diagnostics for listener and audit-session failures. */
  onError?: (error: unknown, phase: 'listener' | 'release') => void;
}

export interface PromptPreviewAuditReadOptions {
  signal?: AbortSignal;
}

/** Scope every read, including a late release, to the original conversation and peer. */
export function createDevicePromptPreviewEndpoint(
  rpc: Pick<AgentDeviceRpcClient, 'preparePromptPreviewExecutionModelRequest' | 'getPromptPreviewAuditPage' | 'getPromptPreviewAuditDetail' | 'releasePromptPreviewAuditSession'>,
  conversationId: string,
  createId: () => string,
): PromptPreviewEndpoint {
  return {
    prepareExecutionModelRequest(id, _config, { inputText, signal, source }) {
      if (id !== conversationId) throw new Error('prompt_preview_conversation_mismatch');
      return rpc.preparePromptPreviewExecutionModelRequest({
        requestId: createId(),
        conversationId,
        ...(source ? { source } : inputText === undefined ? {} : { inputText }),
      }, { signal });
    },
    previewClient: {
      getAuditPage: (request, options) => rpc.getPromptPreviewAuditPage({ ...request, conversationId }, options),
      getAuditDetail: (request, options) => rpc.getPromptPreviewAuditDetail({ ...request, conversationId }, options),
      async releaseAuditSession(request) {
        await rpc.releasePromptPreviewAuditSession({ ...request, conversationId });
      },
    },
  };
}

/**
 * Headless controller for the prompt preview/edit dialog.
 *
 * Call {@link open}, {@link close}, {@link generate} to drive the dialog.
 * Subscribe via {@link subscribe} for state updates.
 */
export class PromptPreviewController {
  private readonly options: PromptPreviewControllerOptions;
  private readonly listeners = new Set<PreviewDialogListener>();
  private generation = 0;
  private activeAbortController?: AbortController;
  private activeExecution?: { descriptor: PromptPreviewPreparedExecution; client: PromptPreviewClient };
  private state: PromptPreviewDialogState = {
    open: false,
    baseMode: 'preview',
    activeTab: 'tree',
    loading: false,
    progress: 0,
    currentStep: 'idle',
    currentStepDisplay: null,
    currentPlugin: null,
    result: null,
    lastUpdated: null,
    formFieldsToScrollTo: [],
  };

  constructor(options: PromptPreviewControllerOptions) {
    this.options = options;
  }

  /** Open the dialog with an optional base mode. */
  open(baseMode?: 'preview' | 'edit'): void {
    this.invalidateActiveSession('prompt preview reopened');
    this.state = {
      ...this.state,
      open: true,
      baseMode: baseMode ?? 'preview',
      loading: false,
      progress: 0,
      currentStep: 'starting',
      lastRequestUnavailable: false,
      currentStepDisplay: null,
      currentPlugin: null,
      result: null,
      lastUpdated: null,
      formFieldsToScrollTo: [],
    };
    this.emit();
  }

  /** Close the dialog. */
  close(): void {
    this.invalidateActiveSession('prompt preview closed');
    this.state = {
      ...this.state,
      open: false,
      baseMode: 'preview',
      lastUpdated: null,
      formFieldsToScrollTo: [],
    };
    this.emit();
  }

  /** Set the active tab in the dialog. */
  setActiveTab(tab: 'flat' | 'tree'): void {
    this.state = { ...this.state, activeTab: tab };
    this.emit();
  }

  /** Set form fields to scroll to (for edit mode navigation). */
  setFormFieldsToScrollTo(fieldPaths: string[]): void {
    this.state = { ...this.state, formFieldsToScrollTo: fieldPaths };
    this.emit();
  }

  /**
   * Generate a preview of the prompt tree.
   * @param agentFrameworkConfig  The agent's framework configuration
   * @param conversationId        Durable conversation identity. The controller
   *                              loads execution-equivalent context itself;
   *                              UI resident messages are never accepted.
   * @param inputText             Optional input text to include in the preview
   */
  async generate(
    agentFrameworkConfig: AgentFrameworkConfig,
    conversationId: string,
    inputText?: string,
    source?: 'last-request',
  ): Promise<PromptPreviewResult | null> {
    const generation = ++this.generation;
    this.activeAbortController?.abort(new Error('prompt preview superseded'));
    this.releaseActiveAuditSession();
    const abortController = new AbortController();
    this.activeAbortController = abortController;
    this.state = {
      ...this.state,
      loading: true,
      progress: 0,
      currentStep: 'preparing',
      lastRequestUnavailable: false,
      currentStepDisplay: null,
      result: null,
      lastUpdated: null,
    };
    this.emit();

    try {
      const endpoint = this.options.resolveExecutor
        ? await this.options.resolveExecutor(conversationId, abortController.signal) ?? this.options
        : this.options;
      abortController.signal.throwIfAborted();
      const execution = await endpoint.prepareExecutionModelRequest(
        conversationId,
        agentFrameworkConfig,
        {
          ...(source ? { source } : inputText === undefined ? {} : { inputText }),
          signal: abortController.signal,
        },
      );
      assertPromptPreviewPreparedExecution(execution);
      if (generation !== this.generation || abortController.signal.aborted) {
        this.releaseAuditSession(execution, endpoint.previewClient);
        return null;
      }
      this.activeExecution = { descriptor: execution, client: endpoint.previewClient };
      // Both views navigate the exact retained request. Running prompt plugins
      // again here would create a different tree and omit appended history.
      const resultWithAudit: PromptPreviewResult = { flatPrompts: [], processedPrompts: [], audit: execution };

      this.state = {
        ...this.state,
        loading: false,
        progress: 1,
        currentStep: 'complete',
        currentStepDisplay: null,
        currentPlugin: null,
        result: resultWithAudit,
        lastUpdated: new Date(),
      };
      this.emit();
      return resultWithAudit;
    } catch (error) {
      if (generation !== this.generation || abortController.signal.aborted) return null;
      this.releaseActiveAuditSession();
      this.state = {
        ...this.state,
        loading: false,
        progress: 0,
        currentStep: 'error',
        lastRequestUnavailable: source === 'last-request' && error instanceof Error &&
          /(?:^|\s)prompt_preview_last_request_unavailable$/u.test(error.message),
        currentStepDisplay: null,
        currentPlugin: null,
        result: null,
      };
      this.emit();
      return null;
    }
  }

  /** Load one bounded message-navigation page for the active exact request. */
  async getAuditPage(
    request: PromptPreviewAuditPageRequest,
    options: PromptPreviewAuditReadOptions = {},
  ): Promise<PromptPreviewAuditPage> {
    assertPromptPreviewAuditPageRequest(request);
    const { generation, client } = this.assertActiveRequest(request.sessionId, request.expectedRevision);
    const linked = this.createReadSignal(options.signal);
    try {
      const page = await client.getAuditPage(request, { signal: linked.signal });
      this.assertStillActive(generation, request.sessionId, request.expectedRevision);
      assertPromptPreviewAuditPage(page, {
        expectedSessionId: request.sessionId,
        expectedRevision: request.expectedRevision,
        maxBytes: request.maxBytes,
        maxEntries: request.limit,
      });
      return page;
    } catch (error) {
      if (!this.isStillActive(generation, request.sessionId, request.expectedRevision)) {
        throw new PromptPreviewAuditError('stale_revision', error);
      }
      throw error;
    } finally {
      linked.dispose();
    }
  }

  /** Load one bounded raw canonical UTF-8 chunk for an entry or the full request. */
  async getAuditDetail(
    request: PromptPreviewAuditDetailRequest,
    options: PromptPreviewAuditReadOptions = {},
  ): Promise<PromptPreviewAuditDetailChunk> {
    assertPromptPreviewAuditDetailRequest(request);
    const { generation, client } = this.assertActiveRequest(request.sessionId, request.expectedRevision);
    const linked = this.createReadSignal(options.signal);
    try {
      const chunk = await client.getAuditDetail(request, { signal: linked.signal });
      this.assertStillActive(generation, request.sessionId, request.expectedRevision);
      assertPromptPreviewAuditDetailChunk(chunk, request);
      return chunk;
    } catch (error) {
      if (!this.isStillActive(generation, request.sessionId, request.expectedRevision)) {
        throw new PromptPreviewAuditError('stale_revision', error);
      }
      throw error;
    } finally {
      linked.dispose();
    }
  }

  // ── Subscription ──────────────────────────────────────────────

  subscribe(listener: PreviewDialogListener): () => void {
    this.listeners.add(listener);
    safelyNotify(listener, this.state, error => {
      this.reportError(error, 'listener');
    });
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): PromptPreviewDialogState {
    return this.state;
  }

  // ── Private ───────────────────────────────────────────────────

  private emit(): void {
    for (const listener of this.listeners) {
      safelyNotify(listener, this.state, error => {
        this.reportError(error, 'listener');
      });
    }
  }

  private assertActiveRequest(sessionId: string, revision: string) {
    const active = this.activeExecution;
    if (
      active === undefined || active.descriptor.sessionId !== sessionId || active.descriptor.revision !== revision ||
      this.activeAbortController?.signal.aborted !== false
    ) throw new PromptPreviewAuditError('stale_revision');
    return { generation: this.generation, client: active.client };
  }

  private assertStillActive(generation: number, sessionId: string, revision: string): void {
    if (!this.isStillActive(generation, sessionId, revision)) {
      throw new PromptPreviewAuditError('stale_revision');
    }
  }

  private isStillActive(generation: number, sessionId: string, revision: string): boolean {
    const active = this.activeExecution?.descriptor;
    return generation === this.generation && active?.sessionId === sessionId &&
      active.revision === revision && this.activeAbortController?.signal.aborted === false;
  }

  private createReadSignal(externalSignal: AbortSignal | undefined): {
    signal: AbortSignal;
    dispose(): void;
  } {
    const activeSignal = this.activeAbortController?.signal;
    if (activeSignal === undefined || activeSignal.aborted) {
      throw new PromptPreviewAuditError('stale_revision');
    }
    const controller = new AbortController();
    const abort = (signal: AbortSignal) => {
      if (!controller.signal.aborted) controller.abort(signal.reason);
    };
    const onActiveAbort = () => {
      abort(activeSignal);
    };
    const onExternalAbort = () => {
      if (externalSignal !== undefined) abort(externalSignal);
    };
    activeSignal.addEventListener('abort', onActiveAbort, { once: true });
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    if (activeSignal.aborted) abort(activeSignal);
    if (externalSignal?.aborted === true) abort(externalSignal);
    return {
      signal: controller.signal,
      dispose: () => {
        activeSignal.removeEventListener('abort', onActiveAbort);
        externalSignal?.removeEventListener('abort', onExternalAbort);
      },
    };
  }

  private invalidateActiveSession(reason: string): void {
    this.generation += 1;
    this.activeAbortController?.abort(new Error(reason));
    this.activeAbortController = undefined;
    this.releaseActiveAuditSession();
  }

  private releaseActiveAuditSession(): void {
    const execution = this.activeExecution;
    this.activeExecution = undefined;
    if (execution !== undefined) this.releaseAuditSession(execution.descriptor, execution.client);
  }

  private releaseAuditSession(execution: PromptPreviewPreparedExecution, client: PromptPreviewClient): void {
    try {
      const release = client.releaseAuditSession({
        sessionId: execution.sessionId,
        expectedRevision: execution.revision,
      });
      void Promise.resolve(release).catch((error: unknown) => {
        this.reportError(error, 'release');
      });
    } catch (error) {
      this.reportError(error, 'release');
    }
  }

  private reportError(error: unknown, phase: 'listener' | 'release'): void {
    try {
      this.options.onError?.(error, phase);
    } catch (diagnosticError) {
      void diagnosticError;
    }
  }
}

function safelyNotify(
  listener: PreviewDialogListener,
  state: PromptPreviewDialogState,
  onError?: (error: unknown) => void,
): void {
  try {
    listener({ ...state });
  } catch (error) {
    try {
      onError?.(error);
    } catch (diagnosticError) {
      void diagnosticError;
    }
  }
}
