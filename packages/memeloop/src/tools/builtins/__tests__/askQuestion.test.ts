import { describe, expect, it, vi } from 'vitest';

const nativeCrypto = globalThis.crypto;
vi.stubGlobal('crypto', {
  getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto),
  randomUUID: () => 'q-1',
});

const waitForQuestionAnswer = vi.fn<(...parameters: unknown[]) => Promise<string>>();
import { toolSchemaToJsonSchema } from '../../schemaRegistry.js';
import { ASK_QUESTION_TOOL_ID, askQuestionConfigSchema, askQuestionImpl, durableAskQuestionSchema } from '../askQuestion.js';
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
  it('uses the same text defaults and advertises a timeout only for a waiting broker', () => {
    expect(ASK_QUESTION_TOOL_ID).toBe('ask-question');
    for (const schema of [askQuestionConfigSchema, durableAskQuestionSchema]) {
      expect(schema.parse({ question: '  Q  ' })).toEqual({ question: 'Q', inputType: 'text', allowFreeform: true });
      expect(toolSchemaToJsonSchema(schema)).toMatchObject({
        required: ['question'], additionalProperties: false, properties: { inputType: { default: 'text' }, options: { minItems: 1, maxItems: 64 } },
      });
    }
    expect(toolSchemaToJsonSchema(askQuestionConfigSchema)).toHaveProperty('properties.timeoutMs');
    expect(toolSchemaToJsonSchema(durableAskQuestionSchema)).not.toHaveProperty('properties.timeoutMs');
    expect(durableAskQuestionSchema.safeParse({ question: 'Q', timeoutMs: 100 }).success).toBe(false);
    for (const timeoutMs of [0, -1, 1.5, 3_600_001]) expect(askQuestionConfigSchema.safeParse({ question: 'Q', timeoutMs }).success).toBe(false);
  });

  it.each(['single-select', 'multi-select'])('requires nonempty, unambiguous options for %s before waiting', async inputType => {
    const notifyAskQuestion = vi.fn();
    const wait = vi.fn();
    const context = { activeToolConversationId: 'c', notifyAskQuestion, questionWaits: { waitForQuestionAnswer: wait } } as unknown as BuiltinToolContext;
    for (const options of [undefined, [], [{ label: ' ' }], [{ label: ' a' }, { label: 'a ' }], [{ label: 'a', id: 'x' }],
      Array.from({ length: 65 }, (_, i) => ({ label: String(i) }))]) {
      const args = { question: 'Q', inputType, options };
      expect(durableAskQuestionSchema.safeParse(args).success).toBe(false);
      expect(await askQuestionImpl(args, context)).toEqual({ error: 'invalid_askQuestion_args' });
    }
    expect(wait).not.toHaveBeenCalled();
    expect(notifyAskQuestion).not.toHaveBeenCalled();
    const valid = { question: 'Q', inputType, options: [{ label: ' A ', description: 'Details' }], allowFreeform: false };
    const expected = { ...valid, options: [{ label: 'A', description: 'Details' }] };
    expect(durableAskQuestionSchema.parse(valid)).toEqual(expected);
    expect(askQuestionConfigSchema.parse(valid)).toEqual(expected);
  });

  it('returns invalid args error', async () => {
    const r = await askQuestionImpl({}, {} as any);
    expect(r).toEqual({ error: 'invalid_askQuestion_args' });
  });

  it('notifies and returns result', async () => {
    waitForQuestionAnswer.mockResolvedValueOnce('yes');
    const notifyAskQuestion = vi.fn();
    const r = await askQuestionImpl({ question: 'Q1' }, {
      activeToolConversationId: 'c1',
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
      activeToolConversationId: 'c1',
      notifyAskQuestion: vi.fn(),
      questionWaits: waits(),
    } as any);
    expect(waitForQuestionAnswer).toHaveBeenCalledWith('q-1', 1234);
    expect(r).toEqual({ error: 'askQuestion_timeout' });
  });
});

describe('answer lifecycle', () => {
  const ask = askQuestionImpl;
  it('only accepts a host-bound conversation', async () => {
    const notifyAskQuestion = vi.fn();
    const context = { questionWaits: new QuestionWaitBroker(), notifyAskQuestion } as unknown as BuiltinToolContext;
    await expect(ask({ question: 'Q' }, context)).resolves.toHaveProperty('error');
    await expect(ask({ question: 'Q', conversationId: 'other' }, { ...context, activeToolConversationId: 'here' })).resolves.toHaveProperty('error');
    expect(notifyAskQuestion).not.toHaveBeenCalled();
  });

  it('keeps waiting over five minutes, but honours explicit timeouts', async () => {
    vi.useFakeTimers();
    try {
      const questionWaits = new QuestionWaitBroker();
      const context = { questionWaits, notifyAskQuestion: vi.fn(), activeToolConversationId: 'here' } as unknown as BuiltinToolContext;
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
    const context = { questionWaits, notifyAskQuestion, operationSignal: controller.signal, activeToolConversationId: 'here' } as unknown as BuiltinToolContext;
    await expect(ask({ question: 'Q' }, context)).resolves.toEqual({ result: 'ok' });
    const pending = ask({ question: 'Q' }, context);
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    expect(questionWaits.resolveQuestionAnswer('q-1', 'late')).toBe(false);
    await expect(ask({ question: 'Q' }, context)).rejects.toThrow('stopped');
    expect(notifyAskQuestion).toHaveBeenCalledTimes(2);
  });
});
