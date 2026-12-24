import { describe, expect, it, vi } from 'vitest';

const nativeCrypto = globalThis.crypto;
vi.stubGlobal('crypto', {
  getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto),
  randomUUID: () => 'q-1',
});

const waitForQuestionAnswer = vi.fn<(...parameters: unknown[]) => Promise<string>>();
import { askQuestionImpl } from '../askQuestion.js';
import { askUserQuestionImpl } from '../askUserQuestion.js';
import { QuestionWaitBroker } from '../questionWaitRegistry.js';
import type { BuiltinToolContext } from '../types.js';

function waits() {
  return {
    waitForQuestionAnswer: (questionId: string, timeoutMs: number | undefined, _signal: AbortSignal, notify: () => void) => {
      notify();
      return waitForQuestionAnswer(questionId, timeoutMs);
    },
  };
}

describe('askQuestionImpl', () => {
  it('returns invalid args error', async () => {
    const r = await askQuestionImpl({}, {} as any);
    expect(r).toEqual({ error: 'invalid_askQuestion_args' });
  });

  it('notifies and returns result', async () => {
    waitForQuestionAnswer.mockResolvedValueOnce('yes');
    const notifyAskQuestion = vi.fn();
    const r = await askQuestionImpl({ question: 'Q1', conversationId: 'c1' }, {
      notifyAskQuestion,
      questionWaits: waits(),
    } as any);
    expect(notifyAskQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ questionId: 'q-1', question: 'Q1', conversationId: 'c1' }),
    );
    expect(waitForQuestionAnswer).toHaveBeenCalledWith('q-1', undefined);
    expect(r).toEqual({ result: 'yes' });
  });

  it('uses timeoutMs and returns wait error', async () => {
    waitForQuestionAnswer.mockRejectedValueOnce(new Error('askQuestion_timeout'));
    const r = await askQuestionImpl({ question: 'Q1', timeoutMs: 1234 }, {
      notifyAskQuestion: vi.fn(),
      questionWaits: waits(),
    } as any);
    expect(waitForQuestionAnswer).toHaveBeenCalledWith('q-1', 1234);
    expect(r).toEqual({ error: 'askQuestion_timeout' });
  });
});

describe.each([askQuestionImpl, askUserQuestionImpl])('%s answer lifecycle', ask => {
  it('keeps waiting over five minutes, but honours explicit timeouts', async () => {
    vi.useFakeTimers();
    try {
      const questionWaits = new QuestionWaitBroker();
      const context = { questionWaits, notifyAskQuestion: vi.fn() } as unknown as BuiltinToolContext;
      const answer = ask({ question: 'Q' }, context);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(questionWaits.resolveQuestionAnswer('q-1', 'yes')).toBe(true);
      await expect(answer).resolves.toEqual({ result: 'yes' });
      const timed = ask({ question: 'Q', timeoutMs: 100 }, context);
      await vi.advanceTimersByTimeAsync(100);
      await expect(timed).resolves.toEqual({ error: 'askQuestion_timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('registers before notify, cleans up on abort and never notifies after cancellation', async () => {
    const questionWaits = new QuestionWaitBroker();
    const controller = new AbortController();
    const notifyAskQuestion = vi.fn().mockImplementationOnce(() => questionWaits.resolveQuestionAnswer('q-1', 'ok'));
    const context = { questionWaits, notifyAskQuestion, operationSignal: controller.signal } as unknown as BuiltinToolContext;
    await expect(ask({ question: 'Q' }, context)).resolves.toEqual({ result: 'ok' });
    const pending = ask({ question: 'Q' }, context);
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    expect(questionWaits.resolveQuestionAnswer('q-1', 'late')).toBe(false);
    await expect(ask({ question: 'Q' }, context)).rejects.toThrow('stopped');
    expect(notifyAskQuestion).toHaveBeenCalledTimes(2);
  });
});
