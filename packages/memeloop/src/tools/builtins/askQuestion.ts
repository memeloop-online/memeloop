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

/** Must match the public call name and the durable presentation discriminator. */
export const ASK_QUESTION_TOOL_ID = 'ask-question';

const questionArguments = z.strictObject({
  question: z.string().trim().min(1).meta({ title: 'Question', description: 'The question to ask the user.' }),
  inputType: z.enum(['single-select', 'multi-select', 'text']).default('text').meta({
    title: 'Input type',
    description: 'Defaults to text. For single-select or multi-select, supply non-empty options with distinct labels.',
  }),
  options: z.array(z.strictObject({
    label: z.string().trim().min(1).meta({ title: 'Label', description: 'Display text for this option' }),
    description: z.string().optional().meta({ title: 'Description', description: 'Optional longer description' }),
  })).min(1).max(64).refine(options => new Set(options.map(option => option.label)).size === options.length, {
    message: 'Option labels must be unique',
  }).optional().meta({ title: 'Options', description: 'Required for single-select and multi-select; ignored for text.' }),
  allowFreeform: z.boolean().default(true).meta({ title: 'Allow free-form input', description: 'Allow a custom response in addition to the choices.' }),
}).refine(input => input.inputType === 'text' || input.options !== undefined, {
  path: ['options'],
  message: 'A selection requires at least one option',
});

/** Turn-ending hosts never register a timer or accept a caller-supplied question identity. */
export const durableAskQuestionSchema: ToolSchemaWithSafeParse<Omit<AskQuestionConfig, 'timeoutMs'>> = questionArguments.meta({
  title: ASK_QUESTION_TOOL_ID,
  description: "Pause to ask a clarifying question. The user's answer arrives in the next turn.",
  examples: [{ question: 'Which wiki workspace?', inputType: 'single-select', options: [{ label: 'My Wiki' }, { label: 'Work Wiki' }] }],
});

/** Only the runtime-scoped broker can honour an explicit waiting deadline. */
export const askQuestionConfigSchema: ToolSchemaWithSafeParse<AskQuestionConfig> = questionArguments.safeExtend({
  timeoutMs: z.number().int().positive().max(3_600_000).optional().meta({ description: 'Optional wait limit in milliseconds (at most one hour).' }),
});

export async function askQuestionImpl(
  arguments_: Record<string, unknown>,
  context: BuiltinToolContext,
): Promise<{ result: string } | { error: string }> {
  const parsed = askQuestionConfigSchema.safeParse(arguments_);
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
