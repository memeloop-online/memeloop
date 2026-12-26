/**
 * TidGi `defineTool.ts` 逐行迁移；持久化改为 `WorkflowContext.persistAgentMessage`（memeloop）。
 */
import type { ChatMessage } from '../conversation/index.js';
import { appendLocalMessageEvent } from '../loopAPI/agent-tool-loop/localMessageEvent.js';
import { findPromptById } from '../promptUtilities/promptConcat.js';
import { TOOL_PARAMETER_PARSE_ERROR_KEY } from '../promptUtilities/responsePatternUtility.js';
import type { ToolCallingMatch } from '../promptUtilities/responsePatternUtility.js';
import { safeErrorMessageFromUnknown } from '../safeError.js';
import { evaluateApproval } from './approval.js';
import type {
  AddToolResultOptions,
  InferToolSchema,
  PostProcessHandlerContext,
  ResponseHandlerContext,
  ToolDefinition,
  ToolExecutionResult,
  ToolHandlerContext,
  ToolSchema,
} from './defineToolTypes.js';
import { executeToolCallsParallel, executeToolCallsSequential } from './parallelExecution.js';
import { disabledToolNames, isToolDisabled, type ToolHookBinding, toolHookBinding } from './toolPolicy.js';
import type { AIResponseContext, DefineToolWorkflowContext, PostProcessContext, PromptConcatHookContext, PromptConcatTool } from './types.js';

const MAX_TOOL_RESULT_CHARS = 32_000;

const logger = {
  debug: (..._a: unknown[]) => {},
  warn: (...a: unknown[]) => {
    console.warn('[memeloop.defineTool]', ...a);
  },
  error: (...a: unknown[]) => {
    console.error('[memeloop.defineTool]', ...a);
  },
};

function requestRuntimeToolApproval(input: {
  context: DefineToolWorkflowContext;
  requestId?: string;
  approvalId: string;
  toolName: string;
  parameters: Record<string, unknown>;
  originalText?: string;
  timeoutMs?: number;
}): Promise<'allow' | 'deny'> {
  const broker = input.context.toolApprovals;
  if (!broker || !input.context.runtimeId) {
    throw new Error('Tool approval requires a runtime-scoped ToolApprovalBroker');
  }
  const conversationId = input.context.agent.id;
  return broker.requestApproval(
    {
      approvalId: input.approvalId,
      runtimeId: input.context.runtimeId,
      runId: input.requestId?.trim() || `${conversationId}:prompt-plugin`,
      conversationId,
      agentId: conversationId,
      toolName: input.toolName,
      parameters: input.parameters,
      originalText: input.originalText,
      created: new Date(),
    },
    {
      timeoutMs: input.timeoutMs ?? 60_000,
      signal: input.context.operationSignal,
    },
  );
}

export type {
  AddToolResultOptions,
  InferToolSchema,
  PostProcessHandlerContext,
  ResponseHandlerContext,
  ToolDefinition,
  ToolExecutionResult,
  ToolHandlerContext,
  ToolSchema,
  ToolSchemaInput,
} from './defineToolTypes.js';

export function defineTool<
  TConfigSchema extends ToolSchema,
  TLLMToolSchemas extends Record<string, ToolSchema> = Record<string, ToolSchema>,
>(
  definition: ToolDefinition<TConfigSchema, TLLMToolSchemas>,
  options?: { pluginRegistry?: Map<string, PromptConcatTool> },
): {
  tool: PromptConcatTool;
  toolId: string;
  configSchema: TConfigSchema;
  llmToolSchemas: TLLMToolSchemas | undefined;
  displayName: string;
  description: string;
} {
  const {
    toolId,
    configSchema,
    llmToolSchemas,
    onProcessPrompts,
    onResponseComplete,
    onPostProcess,
  } = definition;
  function parseConfig({ toolId: _id, approval: _approval, optional: _optional, ...parameters }: ToolHookBinding): InferToolSchema<TConfigSchema> {
    return configSchema.parse(parameters) as InferToolSchema<TConfigSchema>;
  }

  const tool: PromptConcatTool = (hooks) => {
    if (onProcessPrompts) {
      hooks.processPrompts.tapAsync(`${toolId}-processPrompts`, async (context, callback) => {
        try {
          const { toolConfig, prompts, messages, workflowContext, registerModelTool, toolPolicy, contributions, workflowInputs } = context as PromptConcatHookContext;
          workflowContext.operationSignal?.throwIfAborted();

          const disabled = disabledToolNames(toolPolicy, workflowContext.tools);
          if (toolConfig?.toolId !== toolId || isToolDisabled(disabled, toolId)) {
            callback();
            return;
          }

          const handlerContext: ToolHandlerContext<TConfigSchema> = {
            config: parseConfig(toolConfig),
            toolConfig,
            prompts,
            messages,
            workflowContext,
            toolPolicy,
            contributions,
            workflowInputs,
            registerModelTool,
            findPrompt: (id: string) => findPromptById(prompts, id),
          };

          await onProcessPrompts(handlerContext);
          workflowContext.operationSignal?.throwIfAborted();
          callback();
        } catch (error) {
          logger.error(
            `Error in ${toolId} processPrompts handler`,
            safeErrorMessageFromUnknown(error, { fallback: 'Prompt handler failed' }),
          );
          callback();
        }
      });
    }

    if (onResponseComplete) {
      hooks.responseComplete.tapAsync(`${toolId}-responseComplete`, async (context, callback) => {
        try {
          const {
            workflowContext,
            response,
            toolCalls,
            isParallel,
            toolPolicy,
            contributions,
            workflowInputs,
            requestId,
          } = context as AIResponseContext;

          const disabled = disabledToolNames(toolPolicy, workflowContext.tools);
          const ourToolConfig = toolHookBinding(toolPolicy, toolId);
          if (!ourToolConfig || isToolDisabled(disabled, toolId)) {
            callback();
            return;
          }

          // A native provider tool call commonly completes with no assistant
          // text.  The canonical call list is authoritative, so empty text is
          // only a no-op when there are no calls either.
          const allCalls = toolCalls.filter(call => !isToolDisabled(disabled, call.toolId));
          if (response.status !== 'done' || (response.content.length === 0 && allCalls.length === 0)) {
            callback();
            return;
          }

          // The loop owns protocol parsing and native-stream normalization.
          // Plugins consume that one canonical call list and never re-parse
          // assistant text or manufacture a second tool-call identity.
          const ownedCalls = llmToolSchemas === undefined
            ? allCalls.slice(0, 1)
            : allCalls.filter(call => Object.prototype.hasOwnProperty.call(llmToolSchemas, call.toolId));
          let toolCall: (ToolCallingMatch & { found: true }) | null = ownedCalls[0] ?? null;
          const completedCalls = new Set<ToolCallingMatch>();

          let config: InferToolSchema<TConfigSchema> | undefined;
          try {
            config = parseConfig(ourToolConfig);
          } catch (parseError) {
            logger.warn(`Failed to parse config for ${toolId}`, parseError);
          }

          const pendingMessageWrites: Array<() => Promise<void>> = [];

          const handlerContext: ResponseHandlerContext<TConfigSchema, TLLMToolSchemas> = {
            config,
            toolConfig: ourToolConfig,
            messages: workflowContext.agent.messages,
            workflowContext,
            response,
            toolCall,
            allToolCalls: allCalls,
            isParallel,
            toolPolicy,
            contributions,
            workflowInputs,
            hooks,
            requestId,

            executeToolCall: async <TToolName extends keyof TLLMToolSchemas>(
              toolName: TToolName,
              executor: (
                parameters: InferToolSchema<TLLMToolSchemas[TToolName]>,
                signal: AbortSignal,
              ) => Promise<ToolExecutionResult>,
            ): Promise<boolean> => {
              const toolNameString = String(toolName);
              if (!toolCall || toolCall.toolId !== toolNameString) {
                return false;
              }

              const toolSchema = llmToolSchemas?.[toolName];
              if (!toolSchema) {
                logger.error(`No schema found for tool: ${toolNameString}`);
                return false;
              }

              try {
                workflowContext.operationSignal?.throwIfAborted();
                const parameterParseError = toolCall.parameters[TOOL_PARAMETER_PARSE_ERROR_KEY];
                if (typeof parameterParseError === 'string') {
                  throw new Error(parameterParseError);
                }
                const validatedParameters = toolSchema.parse(
                  toolCall.parameters,
                ) as InferToolSchema<TLLMToolSchemas[TToolName]>;

                const approvalConfig = ourToolConfig.approval;
                const decision = evaluateApproval(
                  approvalConfig,
                  toolNameString,
                  validatedParameters as Record<string, unknown>,
                );
                if (decision === 'deny') {
                  handlerContext.addToolResult({
                    toolName: toolNameString,
                    parameters: validatedParameters,
                    result: 'Tool execution denied by approval policy.',
                    isError: true,
                    duration: 2,
                  });
                  handlerContext.yieldToSelf();
                  return true;
                }
                if (decision === 'pending') {
                  const approvalId = `approval-${crypto.randomUUID()}`;
                  const userDecision = await requestRuntimeToolApproval({
                    context: workflowContext,
                    requestId,
                    approvalId,
                    toolName: toolNameString,
                    parameters: validatedParameters as Record<string, unknown>,
                    originalText: toolCall.originalText,
                    timeoutMs: approvalConfig?.timeoutMs,
                  });
                  if (userDecision === 'deny') {
                    handlerContext.addToolResult({
                      toolName: toolNameString,
                      parameters: validatedParameters,
                      result: 'Tool execution denied by user.',
                      isError: true,
                      duration: 2,
                    });
                    handlerContext.yieldToSelf();
                    return true;
                  }
                }

                const operationSignal = workflowContext.operationSignal ?? new AbortController().signal;
                const result = await executor(validatedParameters, operationSignal);
                operationSignal.throwIfAborted();

                const toolResultDuration = (config as { toolResultDuration?: number } | undefined)?.toolResultDuration ?? 1;
                handlerContext.addToolResult({
                  toolName: toolNameString,
                  parameters: validatedParameters,
                  result: result.success
                    ? (result.data ?? 'Success')
                    : (result.error ?? 'Unknown error'),
                  isError: !result.success,
                  duration: toolResultDuration,
                });

                handlerContext.yieldToSelf();

                await hooks.toolExecuted.promise({
                  workflowContext,
                  toolResult: result,
                  toolInfo: {
                    toolId: toolNameString,
                    parameters: validatedParameters as Record<string, unknown>,
                    originalText: toolCall.originalText,
                  },
                  requestId,
                });

                return true;
              } catch (error) {
                if (workflowContext.operationSignal?.aborted) {
                  workflowContext.operationSignal.throwIfAborted();
                }
                const message = safeErrorMessageFromUnknown(error, {
                  fallback: 'Tool execution failed',
                });
                logger.error(`Tool execution failed: ${toolNameString}`, message);

                handlerContext.addToolResult({
                  toolName: toolNameString,
                  parameters: toolCall.parameters,
                  result: message,
                  isError: true,
                  duration: 2,
                });

                handlerContext.yieldToSelf();

                await hooks.toolExecuted.promise({
                  workflowContext,
                  toolResult: {
                    success: false,
                    error: message,
                  },
                  toolInfo: {
                    toolId: toolNameString,
                    parameters: toolCall.parameters || {},
                  },
                });

                return true;
              }
            },

            addToolResult: (options: AddToolResultOptions) => {
              const resultCallId = options.toolCallId ?? toolCall?.toolCallId;
              const resultCall = options.toolCallId === undefined
                ? toolCall
                : allCalls.find(call => call.toolCallId === options.toolCallId);
              if (resultCall) completedCalls.add(resultCall);
              let resultContent = options.result;
              if (resultContent.length > MAX_TOOL_RESULT_CHARS) {
                const truncated = resultContent.slice(0, MAX_TOOL_RESULT_CHARS);
                resultContent = `${truncated}\n\n[... truncated — result was ${options.result.length} chars, showing first ${MAX_TOOL_RESULT_CHARS}]`;
              }

              const payload: unknown = (() => {
                try {
                  return JSON.parse(resultContent) as unknown;
                } catch {
                  return undefined;
                }
              })();

              pendingMessageWrites.push(async () => {
                const conversationId = workflowContext.agent.id;
                const latestAiMessage = workflowContext.agent.messages
                  .filter((message) => message.role === 'assistant')
                  .at(-1);
                if (!latestAiMessage?.turnId) {
                  throw new Error('Tool result requires a user-rooted assistant turnId');
                }
                const messageId = `tool-result-${crypto.randomUUID()}`;
                const toolResultMessage: ChatMessage = await appendLocalMessageEvent(
                  workflowContext,
                  {
                    conversationId,
                    message: {
                      messageId,
                      turnId: latestAiMessage.turnId,
                      role: 'tool',
                      content: resultContent,
                      parts: [
                        {
                          type: 'tool-result',
                          ...(resultCallId ? { toolCallId: resultCallId } : {}),
                          toolName: options.toolName,
                          parameters: options.parameters,
                          result: resultContent,
                          isError: options.isError ?? false,
                          ...(payload === undefined ? {} : { payload }),
                        },
                      ],
                      duration: options.duration ?? 1,
                      metadata: {
                        isToolResult: true,
                        isError: options.isError ?? false,
                        toolId: options.toolName,
                        toolParameters: options.parameters,
                        isPersisted: false,
                        isComplete: true,
                      },
                    },
                  },
                );

                workflowContext.agent.messages.push(toolResultMessage);
                toolResultMessage.metadata = {
                  ...toolResultMessage.metadata,
                  isPersisted: true,
                };
              });
            },

            yieldToSelf: () => {
              const context_ = context as { actions?: { yieldNextRoundTo?: 'human' | 'self' } };
              if (!context_.actions) {
                context_.actions = {};
              }
              if (context_.actions.yieldNextRoundTo !== 'human') context_.actions.yieldNextRoundTo = 'self';
            },

            yieldToHuman: () => {
              const context_ = context as { actions?: { yieldNextRoundTo?: 'human' | 'self' } };
              if (!context_.actions) {
                context_.actions = {};
              }
              context_.actions.yieldNextRoundTo = 'human';
            },

            executeAllMatchingToolCalls: async <TToolName extends keyof TLLMToolSchemas>(
              toolName: TToolName,
              executor: (
                parameters: InferToolSchema<TLLMToolSchemas[TToolName]>,
                signal: AbortSignal,
              ) => Promise<ToolExecutionResult>,
              options?: { timeoutMs?: number },
            ): Promise<number> => {
              const toolNameString = String(toolName);
              const matchingCalls = allCalls.filter((call) => call.toolId === toolNameString && !completedCalls.has(call));
              if (matchingCalls.length === 0) return 0;

              const toolSchema = llmToolSchemas?.[toolName];
              if (!toolSchema) {
                logger.error(`No schema found for tool: ${toolNameString}`);
                return 0;
              }

              const toolResultDuration = (config as { toolResultDuration?: number } | undefined)?.toolResultDuration ?? 1;

              const entries: Array<{
                call: ToolCallingMatch & { found: true };
                executor: (
                  parameters: Record<string, unknown>,
                  signal: AbortSignal,
                ) => Promise<ToolExecutionResult>;
                timeoutMs?: number;
              }> = [];

              const approvalConfig = ourToolConfig.approval;
              const batchDecision = evaluateApproval(
                approvalConfig,
                toolNameString,
                matchingCalls[0]?.parameters ?? {},
              );
              if (batchDecision === 'deny') {
                for (const call of matchingCalls) {
                  handlerContext.addToolResult({
                    toolCallId: call.toolCallId,
                    toolName: toolNameString,
                    parameters: call.parameters,
                    result: 'Tool execution denied by approval policy.',
                    isError: true,
                    duration: toolResultDuration,
                  });
                }
                handlerContext.yieldToSelf();
                return matchingCalls.length;
              }
              if (batchDecision === 'pending') {
                const approvalId = `approval-batch-${crypto.randomUUID()}`;
                const userDecision = await requestRuntimeToolApproval({
                  context: workflowContext,
                  requestId,
                  approvalId,
                  toolName: toolNameString,
                  parameters: {
                    _batchSize: matchingCalls.length,
                    _firstCallParams: matchingCalls[0]?.parameters,
                  },
                  timeoutMs: approvalConfig?.timeoutMs,
                });
                if (userDecision === 'deny') {
                  for (const call of matchingCalls) {
                    handlerContext.addToolResult({
                      toolCallId: call.toolCallId,
                      toolName: toolNameString,
                      parameters: call.parameters,
                      result: 'Tool execution denied by user.',
                      isError: true,
                      duration: toolResultDuration,
                    });
                  }
                  handlerContext.yieldToSelf();
                  return matchingCalls.length;
                }
              }

              for (const call of matchingCalls) {
                try {
                  const validatedParameters = toolSchema.parse(call.parameters) as InferToolSchema<
                    TLLMToolSchemas[TToolName]
                  >;
                  entries.push({
                    call,
                    executor: async (_parameters, signal) => executor(validatedParameters, signal),
                    timeoutMs: options?.timeoutMs,
                  });
                } catch (validationError) {
                  handlerContext.addToolResult({
                    toolCallId: call.toolCallId,
                    toolName: toolNameString,
                    parameters: call.parameters,
                    result: `Parameter validation failed: ${safeErrorMessageFromUnknown(validationError, { fallback: 'Invalid parameters' })}`,
                    isError: true,
                    duration: toolResultDuration,
                  });
                }
              }

              if (entries.length === 0) return matchingCalls.length;

              let results: Array<{
                call: ToolCallingMatch & { found: true };
                status: string;
                result?: ToolExecutionResult;
                error?: string;
              }>;
              if (isParallel) {
                results = await executeToolCallsParallel(
                  entries,
                  undefined,
                  workflowContext.operationSignal,
                );
              } else {
                results = await executeToolCallsSequential(
                  entries,
                  workflowContext.operationSignal,
                );
              }

              for (const result of results) {
                const isError = result.status !== 'fulfilled' ||
                  (result.result !== undefined && !result.result.success);
                const resultText = result.status === 'timeout'
                  ? (result.error ?? 'Tool execution timed out')
                  : result.status === 'rejected'
                  ? (result.error ?? 'Tool execution failed')
                  : result.result?.success
                  ? (result.result.data ?? 'Success')
                  : (result.result?.error ?? 'Unknown error');

                handlerContext.addToolResult({
                  toolCallId: result.call.toolCallId,
                  toolName: toolNameString,
                  parameters: result.call.parameters,
                  result: resultText,
                  isError,
                  duration: toolResultDuration,
                });

                await hooks.toolExecuted.promise({
                  workflowContext,
                  toolResult: result.result ?? { success: false, error: resultText },
                  toolInfo: {
                    toolId: toolNameString,
                    parameters: result.call.parameters ?? {},
                    originalText: result.call.originalText,
                  },
                  requestId,
                });
              }

              handlerContext.yieldToSelf();
              return matchingCalls.length;
            },
          };

          // Single-call handlers run for every owned call. Batch handlers may
          // complete later calls at once; do not execute those calls twice.
          for (const call of ownedCalls.length > 0 ? ownedCalls : [null]) {
            if (call && completedCalls.has(call)) continue;
            toolCall = call;
            handlerContext.toolCall = call;
            await onResponseComplete(handlerContext);
            workflowContext.operationSignal?.throwIfAborted();
          }
          workflowContext.operationSignal?.throwIfAborted();
          await Promise.all(pendingMessageWrites.map((write) => write()));
          callback();
        } catch (error) {
          logger.error(
            `Error in ${toolId} responseComplete handler`,
            safeErrorMessageFromUnknown(error, { fallback: 'Response handler failed' }),
          );
          callback();
        }
      });
    }

    if (onPostProcess) {
      hooks.postProcess.tapAsync(
        `${toolId}-postProcess`,
        async (context: PostProcessContext, callback) => {
          try {
            const { toolConfig, prompts, messages, workflowContext, llmResponse, toolPolicy, contributions, workflowInputs } = context;
            workflowContext.operationSignal?.throwIfAborted();

            if (toolConfig?.toolId !== toolId || isToolDisabled(disabledToolNames(toolPolicy, workflowContext.tools), toolId)) {
              callback();
              return;
            }

            const handlerContext: PostProcessHandlerContext<TConfigSchema> = {
              config: parseConfig(toolConfig),
              toolConfig,
              prompts,
              messages,
              workflowContext,
              toolPolicy,
              contributions,
              workflowInputs,
              llmResponse,
              findPrompt: (id: string) => findPromptById(prompts, id),
            };

            await onPostProcess(handlerContext);
            workflowContext.operationSignal?.throwIfAborted();
            callback();
          } catch (error) {
            logger.error(
              `Error in ${toolId} postProcess handler`,
              safeErrorMessageFromUnknown(error, { fallback: 'Post-process handler failed' }),
            );
            callback();
          }
        },
      );
    }
  };

  const destination = options?.pluginRegistry;
  if (destination) {
    if (destination.has(toolId)) {
      throw new Error(`Prompt plugin already registered: ${toolId}`);
    }
    destination.set(toolId, tool);
  }

  return {
    tool,
    toolId,
    configSchema,
    llmToolSchemas,
    displayName: definition.displayName,
    description: definition.description,
  };
}
