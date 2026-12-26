import { z } from 'zod';

import { safeErrorMessageFromUnknown } from '../../safeError.js';
import type { ToolSchemaWithSafeParse } from '../defineToolTypes.js';
import type { BuiltinToolContext } from './types.js';

export interface AskQuestionConfig {
  question: string;
  timeoutMs?: number;
  inputType: 'single-select' | 'multi-select' | 'text';
  options?: Array<{ label: string; description?: string }>;
  allowFreeform: boolean;
}

const askQuestionConfigSchemaImpl = z.strictObject({
  question: z.string().trim().min(1),
  timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  inputType: z.enum(['single-select', 'multi-select', 'text']).default('text'),
  options: z
    .array(
      z.object({
        label: z.string().trim().min(1),
        description: z.string().optional(),
      }),
    )
    .optional(),
  allowFreeform: z.boolean().optional().default(true),
});

/** Publicly expose the parser through a structural contract, not Zod's class type. */
export const askQuestionConfigSchema: ToolSchemaWithSafeParse<AskQuestionConfig> = askQuestionConfigSchemaImpl;

/**
 * Must match `tool_use name="ask-question"` extracted by responsePatternUtility.
 */
export const ASK_QUESTION_TOOL_ID = 'ask-question';

export async function askQuestionImpl(
  arguments_: Record<string, unknown>,
  context: BuiltinToolContext,
): Promise<{ result: string } | { error: string }> {
  const parsed = askQuestionConfigSchemaImpl.safeParse(arguments_);
  if (!parsed.success) {
    return { error: 'invalid_askQuestion_args' };
  }
  const conversationId = context.activeToolConversationId;
  if (!conversationId?.trim()) return { error: 'ask-question requires an active conversation' };
  const { question, timeoutMs, inputType, options, allowFreeform } = parsed.data;
  const questionId = crypto.randomUUID();
  context.operationSignal?.throwIfAborted();
  try {
    if (!context.questionWaits) {
      throw new Error('ask-question requires a runtime-scoped QuestionWaitBroker');
    }
    if (!context.notifyAskQuestion) throw new Error('ask-question requires notifyAskQuestion');
    const answer = await context.questionWaits.waitForQuestionAnswer(
      questionId,
      timeoutMs,
      context.operationSignal,
      () => context.notifyAskQuestion?.({ questionId, question, conversationId, inputType, options, allowFreeform }),
    );
    context.operationSignal?.throwIfAborted();
    return { result: answer };
  } catch (error) {
    context.operationSignal?.throwIfAborted();
    return { error: safeErrorMessageFromUnknown(error, { fallback: 'askQuestion_failed' }) };
  }
}
