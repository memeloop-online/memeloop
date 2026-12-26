import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestStorage } from '../../../__tests__/testStorage.js';
import { LoopRegistryImpl } from '../../../loopAPI/registry.js';
import type { ILLMProvider, INetworkService, IToolRegistry } from '../../../types.js';
import { ASK_QUESTION_TOOL_ID, askQuestionImpl, registerBuiltinTools } from '../index.js';
import { QuestionWaitBroker } from '../questionWaitRegistry.js';
import type { BuiltinToolContext } from '../types.js';

// ─── mock questionWaitRegistry ──────────────────────────────────────────
const waitForQuestionAnswer = vi.fn();
vi.mock('../questionWaitRegistry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../questionWaitRegistry.js')>()),
  waitForQuestionAnswer: async (...parameters: unknown[]) => {
    const answer = await (waitForQuestionAnswer(...parameters) as Promise<unknown>);
    return answer;
  },
}));

// ─── mock global fetch for webSearch/webFetch ───────────────────────────
const globalFetch = vi.fn();
globalThis.fetch = globalFetch as unknown as typeof fetch;

// ─── mocks ─────────────────────────────────────────────────────────────
// execFile is mocked to prevent real system calls in LSP stubs.
// Must be defined inside vi.mock factory to avoid hoisting issues.

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => {
    const lastArg = args[args.length - 1];
    if (typeof lastArg === 'function') {
      setImmediate(() => {
        (lastArg as (error: Error | null, output: { stdout: string; stderr: string }) => void)(
          null,
          { stdout: '', stderr: '' },
        );
      });
    }
  },
}));

const nativeCrypto = globalThis.crypto;
vi.stubGlobal('crypto', {
  getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto),
  randomUUID: () => 'mock-uuid-123',
});

// ─── helpers ────────────────────────────────────────────────────────────

function createMinimalContext(overrides: Partial<BuiltinToolContext> = {}): BuiltinToolContext {
  const activeToolConversationId = Object.hasOwn(overrides, 'activeToolConversationId')
    ? overrides.activeToolConversationId
    : 'conv-test-1';
  const storage = createTestStorage();
  const llmProvider: ILLMProvider = {
    name: 'mock',
    chat: vi.fn().mockResolvedValue([]),
  };
  const tools: IToolRegistry = {
    registerTool: vi.fn(),
    getTool: vi.fn(),
    listTools: vi.fn().mockReturnValue([]),
  };
  const network: INetworkService = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  };
  const questionWaits = new QuestionWaitBroker();
  vi.spyOn(questionWaits, 'waitForQuestionAnswer').mockImplementation(
    async (questionId, timeoutMs, _signal, notify) => {
      notify?.();
      return waitForQuestionAnswer(questionId, timeoutMs) as Promise<string>;
    },
  );
  return {
    storage,
    llmProvider,
    tools,
    syncAdapters: [],
    network,
    localNodeId: 'test-node-new-tools',
    loopRegistry: new LoopRegistryImpl(),
    promptPlugins: new Map(),
    questionWaits,
    activeToolConversationId,
    ...overrides,
  };
}

// ══════════════════════════════════════════════════════════════════════════
//  LSP Tool — moved to memeloop-cli
// ══════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════
//  WebSearch Tool — moved to memeloop-cli
// ══════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════
//  WebFetch Tool — moved to memeloop-cli (Node-specific: needs fetch + HTML parsing)
// ══════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════
//  Ask Question Tool
// ══════════════════════════════════════════════════════════════════════════

describe('askQuestionImpl', () => {
  beforeEach(() => {
    waitForQuestionAnswer.mockReset();
  });

  it('returns error for invalid args', async () => {
    const ctx = createMinimalContext();
    const r = await askQuestionImpl({}, ctx);
    expect('error' in r && typeof r.error === 'string').toBe(true);
    expect((r as { error: string }).error).toContain('invalid_askQuestion_args');
  });

  it('requires question field', async () => {
    const ctx = createMinimalContext();
    const r = await askQuestionImpl({ question: '' }, ctx);
    expect('error' in r && typeof r.error === 'string').toBe(true);
  });

  it('notifies and returns answer', async () => {
    waitForQuestionAnswer.mockResolvedValueOnce('yes, proceed');
    const notifyAskQuestion = vi.fn();
    const ctx = createMinimalContext({
      notifyAskQuestion,
      activeToolConversationId: 'conv-1',
    });

    const r = await askQuestionImpl({ question: 'Should I continue?' }, ctx);

    expect(notifyAskQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        questionId: 'mock-uuid-123',
        question: 'Should I continue?',
        conversationId: 'conv-1',
        inputType: 'text',
      }),
    );
    expect(waitForQuestionAnswer).toHaveBeenCalledWith('mock-uuid-123', undefined);
    expect(r).toEqual({ result: 'yes, proceed' });
  });

  it('supports single-select input type with options', async () => {
    waitForQuestionAnswer.mockResolvedValueOnce('opt-a');
    const notifyAskQuestion = vi.fn();
    const ctx = createMinimalContext({ notifyAskQuestion });

    const r = await askQuestionImpl(
      {
        question: 'Pick one',
        inputType: 'single-select',
        options: [
          { label: 'Option A', description: 'First option' },
          { label: 'Option B', description: 'Second option' },
        ],
        allowFreeform: false,
      },
      ctx,
    );

    expect(notifyAskQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        inputType: 'single-select',
        options: expect.arrayContaining([expect.objectContaining({ label: 'Option A' })]),
        allowFreeform: false,
      }),
    );
    expect(r).toEqual({ result: 'opt-a' });
  });

  it('returns error on timeout', async () => {
    waitForQuestionAnswer.mockRejectedValueOnce(new Error('askQuestion_timeout'));
    const ctx = createMinimalContext({ notifyAskQuestion: vi.fn() });

    const r = await askQuestionImpl({ question: 'Q?', timeoutMs: 1000 }, ctx);

    expect(waitForQuestionAnswer).toHaveBeenCalledWith('mock-uuid-123', 1000);
    expect(r).toEqual({ error: 'askQuestion_timeout' });
  });

  it('uses activeToolConversationId when agent is absent', async () => {
    waitForQuestionAnswer.mockResolvedValueOnce('ok');
    const notifyAskQuestion = vi.fn();
    const ctx = createMinimalContext({
      notifyAskQuestion,
      activeToolConversationId: 'tool-conv-2',
    });

    await askQuestionImpl({ question: 'Test' }, ctx);

    expect(notifyAskQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'tool-conv-2' }),
    );
  });
});

// ══════════════════════════════════════════════════════════════════════════
//  Registration tests
// ══════════════════════════════════════════════════════════════════════════

describe('registerBuiltinTools — new tools', () => {
  it('registers all new framework-level tools', () => {
    const registry: IToolRegistry = {
      registerTool: vi.fn(),
      getTool: vi.fn(),
      listTools: vi.fn().mockReturnValue([]),
    };
    const context = createMinimalContext({ notifyAskQuestion: vi.fn() });
    registerBuiltinTools(registry, context);

    const registerMock = vi.mocked(registry.registerTool);
    const toolIds = registerMock.mock.calls.map(([id]) => id);

    expect(toolIds.filter(id => id === ASK_QUESTION_TOOL_ID)).toEqual(['ask-question']);
    expect(toolIds).not.toContain('askUserQuestion');
  });

  it('registered tools are callable functions', () => {
    const registry: IToolRegistry = {
      registerTool: vi.fn(),
      getTool: vi.fn(),
      listTools: vi.fn().mockReturnValue([]),
    };
    const context = createMinimalContext();
    registerBuiltinTools(registry, context);

    const registerMock = vi.mocked(registry.registerTool);
    const calls = registerMock.mock.calls;

    for (const [, fn] of calls) {
      expect(typeof fn).toBe('function');
    }
  });
});
