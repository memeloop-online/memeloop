import type { BackgroundTaskService } from '../../agent-management/backgroundTasks.js';
import type { BuiltinToolContext } from './types.js';

const key = { type: 'string', minLength: 1, maxLength: 512 };
const taskId = key;
const revision = { type: 'integer', minimum: 1 };
const resume = { type: 'string', minLength: 1, maxLength: 4096 };
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

function define(
  toolId: string,
  description: string,
  input: unknown,
  effect: 'read' | 'update',
  invoke: (service: BackgroundTaskService, conversationId: string, arguments_: Record<string, unknown>, context: BuiltinToolContext) => Promise<unknown>,
) {
  return {
    id: `builtin:background:${toolId}`,
    toolId,
    schema: input,
    metadata: { displayName: toolId, description },
    effect,
    scriptCallable: true,
    available: (context: BuiltinToolContext) =>
      Boolean(context.backgroundTasks) &&
      !(context.tools.hasTool?.(toolId) ?? context.tools.getTool(toolId) !== undefined),
    implementation: async (arguments_: Record<string, unknown>, context: BuiltinToolContext) => {
      context.operationSignal?.throwIfAborted();
      if (!context.backgroundTasks || !context.activeToolConversationId) throw new Error('Background work requires a bound conversation');
      return { result: await invoke(context.backgroundTasks, context.activeToolConversationId, arguments_, context) };
    },
  };
}

/** All management actions derive their scope from the host, never from script arguments. */
export const backgroundTools = [
  define(
    'listBackgroundTasks',
    'List this conversation’s background jobs, newest first. Use nextCursor for another page.',
    schema({ cursor: key, limit: { type: 'integer', minimum: 1, maximum: 100 } }),
    'read',
    (service, id, arguments_) => service.list(id, { cursor: arguments_.cursor as string | undefined, limit: arguments_.limit as number | undefined }),
  ),
  define(
    'getBackgroundTask',
    'Read one job’s status, bounded result and resource reference without waiting.',
    schema({ taskId }, ['taskId']),
    'read',
    (service, id, arguments_) => service.get(id, arguments_.taskId as string),
  ),
  define(
    'updateBackgroundTask',
    'Rename a task or change its completion prompt. A null prompt removes the wake-up.',
    schema({ taskId, revision, label: { ...key, maxLength: 240 }, resume: { anyOf: [resume, { type: 'null' }] } }, ['taskId', 'revision']),
    'update',
    (service, id, arguments_) =>
      service.update(id, arguments_.taskId as string, arguments_.revision as number, {
        label: arguments_.label as string | undefined,
        resume: arguments_.resume as string | null | undefined,
      }),
  ),
  define(
    'cancelBackgroundTask',
    'Stop an owned job. Cancelling a join only cancels the wake-up, never its members.',
    schema({ taskId, revision }, ['taskId', 'revision']),
    'update',
    (service, id, arguments_) => service.cancel(id, arguments_.taskId as string, arguments_.revision as number),
  ),
  define(
    'schedule-task',
    'Optionally resume once when specific existing jobs settle. By default child agents run independently. Do not start them again.',
    schema({ afterTasks: { type: 'array', minItems: 1, maxItems: 128, items: key }, resume, yield: { type: 'boolean' } }, ['afterTasks', 'resume']),
    'update',
    (service, id, arguments_, context) =>
      service.schedule({
        conversationId: id,
        runId: context.activeToolRunId,
        toolCallId: context.activeToolCallId,
        signal: context.operationSignal,
        afterTasks: arguments_.afterTasks as string[],
        resume: arguments_.resume as string,
        yield: arguments_.yield as boolean | undefined,
      }),
  ),
];
