import { z } from 'zod';

import type { BackgroundTaskService } from '../../agent-management/backgroundTasks.js';
import { toolSchemaToJsonSchema } from '../schemaRegistry.js';
import type { BuiltinToolContext } from './types.js';

const taskId = z.string().trim().min(1).max(512).regex(/\S/u);
const revision = z.int().positive().describe('Current revision from the task receipt or background-task-read.');
const resume = z.string().min(1).max(4096).regex(/\S/u).describe('Prompt for a single continuation in this conversation.');

function define<T>(
  toolId: string,
  description: string,
  input: z.ZodType<T>,
  effect: 'read' | 'update',
  invoke: (service: BackgroundTaskService, conversationId: string, parameters: T, context: BuiltinToolContext) => Promise<unknown>,
) {
  return {
    id: `builtin:background:${toolId}`,
    toolId,
    schema: toolSchemaToJsonSchema(input),
    metadata: { displayName: toolId, description },
    effect,
    scriptCallable: true,
    available: (context: BuiltinToolContext) =>
      Boolean(context.backgroundTasks) &&
      !(context.tools.hasTool?.(toolId) ?? context.tools.getTool(toolId) !== undefined),
    implementation: async (arguments_: Record<string, unknown>, context: BuiltinToolContext) => {
      context.operationSignal?.throwIfAborted();
      if (!context.backgroundTasks || !context.activeToolConversationId) throw new Error('Background work requires a bound conversation');
      return { result: await invoke(context.backgroundTasks, context.activeToolConversationId, input.parse(arguments_), context) };
    },
  };
}

/** All management actions derive their scope from the host, never from script arguments. */
export const backgroundTools = [
  define(
    'background-task-read',
    'List this conversation’s background jobs newest first with {} or { cursor?, limit? } (default 32, max 100; use nextCursor as cursor). ' +
      'Pass { taskId } alone to read one job’s status, bounded result and resource reference without waiting.',
    z.strictObject({ taskId: taskId.optional(), cursor: taskId.optional(), limit: z.int().min(1).max(100).optional() })
      .refine(
        input => !('taskId' in input) || (input.taskId !== undefined && Object.keys(input).length === 1),
        'Provide taskId alone, without cursor or limit.',
      )
      .meta({ if: { required: ['taskId'] }, then: { maxProperties: 1 } }),
    'read',
    (service, id, input) => input.taskId === undefined ? service.list(id, input) : service.get(id, input.taskId),
  ),
  define(
    'background-task-update',
    'Rename a task or change its completion prompt. A null prompt removes the wake-up.',
    z.strictObject({ taskId, revision, label: z.string().min(1).max(240).regex(/\S/u).optional(), resume: resume.nullish() })
      .refine(input => input.label !== undefined || input.resume !== undefined, 'Provide label or resume.')
      .meta({ minProperties: 3 }),
    'update',
    (service, id, { taskId, revision, ...patch }) => service.update(id, taskId, revision, patch),
  ),
  define(
    'background-task-cancel',
    'Stop an owned job. Cancelling a join only cancels the wake-up, never its members.',
    z.strictObject({ taskId, revision }),
    'update',
    (service, id, input) => service.cancel(id, input.taskId, input.revision),
  ),
  define(
    'background-task-on-finish',
    'Resume once after all selected background tasks settle, including failures and cancellations. Use existing task IDs from this conversation; do not launch them again.',
    z.strictObject({
      afterTasks: z.array(taskId).min(1).max(128).describe('Existing job IDs in result order. Do not include joins or jobs with their own resume prompt.'),
      resume,
      yield: z.boolean().optional().describe('End this turn after successful registration. Otherwise continue without waiting.'),
    }),
    'update',
    (service, id, input, context) =>
      service.schedule({
        conversationId: id,
        runId: context.activeToolRunId,
        toolCallId: context.activeToolCallId,
        signal: context.operationSignal,
        afterTasks: input.afterTasks,
        resume: input.resume,
        yield: input.yield,
      }),
  ),
];
