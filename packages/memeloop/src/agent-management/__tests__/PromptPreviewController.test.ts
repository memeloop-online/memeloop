import { describe, expect, it, vi } from 'vitest';

import { PromptPreviewAuditError } from '../PromptPreviewAudit.js';
import { createDevicePromptPreviewEndpoint, PromptPreviewController } from '../PromptPreviewController.js';
import type {
  PromptPreviewAuditDetailChunk,
  PromptPreviewAuditDetailRequest,
  PromptPreviewAuditPage,
  PromptPreviewAuditPageRequest,
  PromptPreviewClient,
  PromptPreviewGeneratedResult,
  PromptPreviewPreparedExecution,
} from '../types.js';

function preparedExecution(sessionId = 'session.1', revision = 'revision.1'): PromptPreviewPreparedExecution {
  return {
    sessionId,
    revision,
    route: {
      providerId: 'provider',
      logicalModelId: 'logical-model',
      wireModelId: 'wire-model',
      apiMode: 'responses',
    },
    contextStats: { messageCount: 10_000, compactionSummaryCount: 3 },
    initialPage: {
      sessionId,
      revision,
      items: [{
        entryId: 'message.9999',
        entryIndex: 9_999,
        role: 'user',
        source: 'conversation-message',
        preview: 'recent bounded summary',
        canonicalBytes: 31,
      }],
      totalEntries: 10_000,
      previousCursor: 'p.previous',
      hasMoreBefore: true,
      hasMoreAfter: false,
      sampled: true,
    },
  };
}

function pageFor(request: PromptPreviewAuditPageRequest): PromptPreviewAuditPage {
  return {
    sessionId: request.sessionId,
    revision: request.expectedRevision,
    items: [],
    totalEntries: 10_000,
    previousCursor: 'p.previous',
    nextCursor: 'p.next',
    hasMoreBefore: true,
    hasMoreAfter: true,
    sampled: false,
  };
}

function detailFor(request: PromptPreviewAuditDetailRequest): PromptPreviewAuditDetailChunk {
  return {
    sessionId: request.sessionId,
    revision: request.expectedRevision,
    target: request.target,
    canonicalUtf8: new TextEncoder().encode('{"role":"user"}'),
    complete: true,
  };
}

function client(overrides: Partial<PromptPreviewClient> = {}): PromptPreviewClient {
  return {
    generatePreview: vi.fn(async (): Promise<PromptPreviewGeneratedResult> => ({
      flatPrompts: [{ role: 'system', content: 'bounded preview' }],
      processedPrompts: [{ id: 'bounded-node', role: 'system', text: 'bounded preview' }],
    })),
    getAuditPage: vi.fn(async request => pageFor(request)),
    getAuditDetail: vi.fn(async request => detailFor(request)),
    releaseAuditSession: vi.fn(),
    ...overrides,
  };
}

function prepare(execution = preparedExecution()) {
  return vi.fn(async () => execution);
}

describe('PromptPreviewController', () => {
  it('preserves the difference between inherited, cleared and named contribution trees', async () => {
    const prepareExecutionModelRequest = prepare();
    const controller = new PromptPreviewController({ previewClient: client(), prepareExecutionModelRequest });
    const edits = { prompts: [], settings: { show: false, count: 0 }, promptTrees: { rules: [], footer: [{ id: 'group', children: [{ id: 'leaf' }] }] } };
    await controller.generate(undefined, 'chat');
    await controller.generate(edits, 'chat', '');
    expect(prepareExecutionModelRequest).toHaveBeenNthCalledWith(1, 'chat', undefined, { signal: expect.any(AbortSignal) });
    expect(prepareExecutionModelRequest).toHaveBeenNthCalledWith(2, 'chat', edits, { inputText: '', signal: expect.any(AbortSignal) });
    controller.close();
  });

  it('pins inspection to the executor that prepared it, even after a target change', async () => {
    const rpc = {
      preparePromptPreviewExecutionModelRequest: prepare(preparedExecution('remote.session')),
      getPromptPreviewAuditPage: vi.fn(async (input: PromptPreviewAuditPageRequest) => pageFor(input)),
      getPromptPreviewAuditDetail: vi.fn(async (input: PromptPreviewAuditDetailRequest) => detailFor(input)),
      releasePromptPreviewAuditSession: vi.fn(async () => ({ released: true as const })),
    };
    const endpoint = createDevicePromptPreviewEndpoint(rpc, 'chat', () => 'request-remote');
    const local = client();
    let useRemote = true;
    const controller = new PromptPreviewController({
      previewClient: local,
      prepareExecutionModelRequest: prepare(),
      resolveExecutor: async () => useRemote ? endpoint : undefined,
    });
    const contributions = { prompts: [] };
    await controller.generate(contributions, 'chat', 'unsent', 'last-request');
    expect(rpc.preparePromptPreviewExecutionModelRequest).toHaveBeenCalledWith({
      conversationId: 'chat',
      requestId: 'request-remote',
      source: 'last-request',
    }, { signal: expect.any(AbortSignal) });
    useRemote = false;
    const handle = { sessionId: 'remote.session', expectedRevision: 'revision.1' };
    const detail = { ...handle, target: { kind: 'request' as const }, maxBytes: 1024 };
    await controller.getAuditDetail(detail);
    expect(rpc.getPromptPreviewAuditDetail).toHaveBeenCalledWith({ ...detail, conversationId: 'chat' }, expect.anything());
    expect(local.getAuditDetail).not.toHaveBeenCalled();
    await controller.generate(contributions, 'chat');
    expect(rpc.releasePromptPreviewAuditSession).toHaveBeenCalledWith({ ...handle, conversationId: 'chat' });
    controller.close();
    expect(local.releaseAuditSession).toHaveBeenCalledTimes(1);
  });

  it('keeps an unsent draft out of the last dispatched request', async () => {
    const prepareExecutionModelRequest = prepare();
    const controller = new PromptPreviewController({ previewClient: client(), prepareExecutionModelRequest });
    await controller.generate({ prompts: [] }, 'chat', 'draft', 'last-request');
    expect(prepareExecutionModelRequest).toHaveBeenCalledWith('chat', expect.anything(), { source: 'last-request', signal: expect.any(AbortSignal) });
  });

  it('transfers only an opaque bounded audit descriptor, never exact messages or model request', async () => {
    const execution = preparedExecution();
    const previewClient = client();
    const prepareExecutionModelRequest = prepare(execution);
    const controller = new PromptPreviewController({ previewClient, prepareExecutionModelRequest });
    const contributions = { prompts: [] };

    const result = await controller.generate(contributions, 'conversation-long', 'continue');

    expect(prepareExecutionModelRequest).toHaveBeenCalledWith(
      'conversation-long',
      contributions,
      expect.objectContaining({ inputText: 'continue', signal: expect.any(AbortSignal) }),
    );
    expect(previewClient.generatePreview).not.toHaveBeenCalled();
    expect(result).toStrictEqual({ audit: execution });
    expect(result).toEqual(expect.objectContaining({ audit: execution }));
    expect(result).not.toHaveProperty('modelRequest');
    expect(result).not.toHaveProperty('messages');
    expect(result).not.toHaveProperty('contextSegments');
  });

  it('supports isolated multiple views and releases its session on close', async () => {
    const previewClient = client();
    const controller = new PromptPreviewController({
      prepareExecutionModelRequest: prepare(),
      previewClient,
    });
    const first = vi.fn(() => {
      throw new Error('broken renderer');
    });
    const second = vi.fn();
    const unsubscribeFirst = controller.subscribe(first);
    const unsubscribeSecond = controller.subscribe(second);

    controller.open();
    await controller.generate({ prompts: [] }, 'conversation');
    expect(first).toHaveBeenCalled();
    expect(second).toHaveBeenCalled();

    unsubscribeFirst();
    controller.close();
    expect(previewClient.releaseAuditSession).toHaveBeenCalledWith({
      sessionId: 'session.1',
      expectedRevision: 'revision.1',
    });
    unsubscribeSecond();
  });

  it('emits stable localization codes and releases a superseded prepared session', async () => {
    let resolveFirst!: (execution: PromptPreviewPreparedExecution) => void;
    const first = new Promise<PromptPreviewPreparedExecution>(resolve => {
      resolveFirst = resolve;
    });
    const currentExecution = preparedExecution('session.current', 'revision.current');
    const prepareExecutionModelRequest = vi.fn()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(currentExecution);
    const previewClient = client({
      generatePreview: vi.fn(async (_contributions, _execution, onProgress) => {
        onProgress?.({ progress: 0.5, stepCode: 'tool', stepDisplay: 'dynamic tool detail' });
        return { flatPrompts: [], processedPrompts: [] };
      }),
    });
    const controller = new PromptPreviewController({ prepareExecutionModelRequest, previewClient });
    const states: string[] = [];
    controller.subscribe(state => states.push(state.currentStep));

    const stale = controller.generate({ prompts: [] }, 'old');
    const current = controller.generate({ prompts: [] }, 'new');
    resolveFirst(preparedExecution('session.stale', 'revision.stale'));

    await expect(stale).resolves.toBeNull();
    await expect(current).resolves.toBeTruthy();
    expect(previewClient.releaseAuditSession).toHaveBeenCalledWith({
      sessionId: 'session.stale',
      expectedRevision: 'revision.stale',
    });
    expect(states).toContain('preparing');
    expect(previewClient.generatePreview).not.toHaveBeenCalled();
    expect(states.at(-1)).toBe('complete');
    expect(controller.getState().currentStepDisplay).toBeNull();
  });

  it('aborts host prompt generation and in-flight audit reads when the preview closes', async () => {
    let generationSignal: AbortSignal | undefined;
    let detailSignal: AbortSignal | undefined;
    const previewClient = client({
      generatePreview: vi.fn((_contributions, _execution, _progress, options) => {
        generationSignal = options.signal;
        return Promise.resolve({ flatPrompts: [], processedPrompts: [] });
      }),
      getAuditDetail: vi.fn((_request, options) => {
        detailSignal = options.signal;
        return new Promise<PromptPreviewAuditDetailChunk>((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            reject(new Error('aborted'));
          }, { once: true });
        });
      }),
    });
    const controller = new PromptPreviewController({
      prepareExecutionModelRequest: async (_conversationId, _contributions, options) => {
        generationSignal = options.signal;
        return preparedExecution();
      },
      previewClient,
    });
    await controller.generate({ prompts: [] }, 'conversation-close');
    const pending = controller.getAuditDetail({
      sessionId: 'session.1',
      expectedRevision: 'revision.1',
      target: { kind: 'request' },
      maxBytes: 4_096,
    });
    await vi.waitFor(() => {
      expect(detailSignal).toBeDefined();
    });
    controller.close();

    expect(generationSignal?.aborted).toBe(true);
    expect(detailSignal?.aborted).toBe(true);
    await expect(pending).rejects.toBeTruthy();
  });

  it('loads correlated bounded pages/details and rejects stale or oversized host responses', async () => {
    const oversizedPage = pageFor({
      mode: 'around',
      sessionId: 'session.1',
      expectedRevision: 'revision.1',
      entryIndex: 1,
      limit: 1,
      maxBytes: 4_096,
    });
    oversizedPage.items = Array.from({ length: 2 }, (_, index) => ({
      entryId: `message.${index}`,
      entryIndex: index,
      role: 'user' as const,
      source: 'conversation-message' as const,
      preview: 'summary',
      canonicalBytes: 10,
    }));
    const previewClient = client();
    const controller = new PromptPreviewController({
      prepareExecutionModelRequest: prepare(),
      previewClient,
    });
    await controller.generate({ prompts: [] }, 'conversation');

    await expect(controller.getAuditPage({
      mode: 'around',
      sessionId: 'session.1',
      expectedRevision: 'wrong',
      entryIndex: 1,
      limit: 1,
      maxBytes: 4_096,
    })).rejects.toMatchObject({ code: 'stale_revision' });

    vi.mocked(previewClient.getAuditPage).mockResolvedValueOnce(oversizedPage);
    await expect(controller.getAuditPage({
      mode: 'around',
      sessionId: 'session.1',
      expectedRevision: 'revision.1',
      entryIndex: 1,
      limit: 1,
      maxBytes: 4_096,
    })).rejects.toBeInstanceOf(PromptPreviewAuditError);

    const detail = await controller.getAuditDetail({
      sessionId: 'session.1',
      expectedRevision: 'revision.1',
      target: { kind: 'request' },
      maxBytes: 4_096,
    });
    expect(new TextDecoder().decode(detail.canonicalUtf8)).toBe('{"role":"user"}');
  });
});
