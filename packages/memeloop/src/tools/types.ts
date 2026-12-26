/**
 * TidGi-Desktop `agentInstance/tools/types.ts` 迁移并适配 memeloop（无 tapable，用 HookSlot.promise 串行执行）。
 */
import type { ChatMessage } from '../conversation/index.js';
import type { PortableLlmToolDefinition } from '../llm/request.js';
import type { AgentLoopStep } from '../loopAPI/types.js';
import type { ToolCallingMatch } from '../promptUtilities/responsePatternUtility.js';
import type { PromptNode, PromptSource } from '../promptUtilities/types.js';
import type { AgentInstanceModel, WorkflowContext } from '../types.js';
import type { ToolHookBinding } from './toolPolicy.js';

export type { AgentLoopStep };

/** 供 defineTool / 审批使用：agent 视图包含完整 AgentInstance。 */
export type DefineToolWorkflowContext = WorkflowContext & {
  agent: AgentInstanceModel;
};

export type ToolApprovalMode = 'auto' | 'confirm';

export interface ToolApprovalConfig {
  mode: ToolApprovalMode;
  allowPatterns?: string[];
  denyPatterns?: string[];
  timeoutMs?: number;
}

export type ApprovalDecision = 'allow' | 'deny' | 'pending';

export interface ToolApprovalRequest {
  approvalId: string;
  runtimeId: string;
  runId: string;
  conversationId: string;
  agentId: string;
  toolName: string;
  parameters: Record<string, unknown>;
  /** SHA-256 of the strict canonical parameter snapshot bound to this approval. */
  parameterDigest: string;
  originalText?: string;
  created: Date;
}

export type ToolApprovalRequestInput = Omit<ToolApprovalRequest, 'parameterDigest'>;

export type YieldNextRoundTarget = 'human' | 'self' | `agent:${string}`;

export interface ToolActions {
  yieldNextRoundTo?: YieldNextRoundTarget;
  newUserMessage?: string;
  toolCalling?: ToolCallingMatch;
}

export interface BaseToolContext extends PromptSource {
  workflowContext: DefineToolWorkflowContext;
  metadata?: Record<string, unknown>;
  actions?: ToolActions;
}

export interface PromptConcatHookContext extends BaseToolContext {
  messages: ChatMessage[];
  prompts: PromptNode[];
  toolConfig: ToolHookBinding;
  /** Register one turn-scoped native model tool discovered by this plugin. */
  /** Dynamic adapters may opt a specific, validated name into this request's script catalog. */
  registerModelTool: (tool: PortableLlmToolDefinition, options?: { scriptCallable?: boolean }) => void;
}

export interface PostProcessContext extends Omit<PromptConcatHookContext, 'registerModelTool'> {
  llmResponse: string;
}

/** 流式响应子集（memeloop ILLMProvider 聚合为最终文本后注入） */
export interface AIStreamResponseSubset {
  status: 'update' | 'done';
  content: string;
}

export interface AIResponseContext extends BaseToolContext {
  response: AIStreamResponseSubset;
  /** Canonical calls already normalized from the provider stream (or the explicitly enabled text protocol). */
  toolCalls: Array<ToolCallingMatch & { found: true }>;
  isParallel: boolean;
  requestId?: string;
  isFinal?: boolean;
}

export interface UserMessageContext extends BaseToolContext {
  content: {
    text: string;
    file?: unknown;
    wikiTiddlers?: Array<{ workspaceName: string; tiddlerTitle: string }>;
  };
  messageId: string;
  timestamp: Date;
}

export interface AgentStatusContext extends BaseToolContext {
  status: {
    state: 'working' | 'completed' | 'failed' | 'canceled';
    modified: Date;
  };
}

export interface ToolExecutionContext extends BaseToolContext {
  toolResult: {
    success: boolean;
    data?: string;
    error?: string;
    metadata?: Record<string, unknown>;
  };
  toolInfo: {
    toolId: string;
    parameters: Record<string, unknown>;
    originalText?: string;
  };
  requestId?: string;
}

/** Call back to advance the series, or pass an error to stop it. */
export type TapAsyncHandler<TContext = unknown> = {
  bivarianceHack(context: TContext, callback: (error?: Error | null) => void): unknown;
}['bivarianceHack'];

export interface HookSlot<TContext = unknown> {
  tapAsync(name: string, function_: TapAsyncHandler<TContext>): void;
  promise(context: TContext): Promise<void>;
}

export interface PromptConcatHooks {
  processPrompts: HookSlot;
  finalizePrompts: HookSlot;
  postProcess: HookSlot;
  userMessageReceived: HookSlot;
  agentStatusChanged: HookSlot;
  toolExecuted: HookSlot;
  responseUpdate: HookSlot;
  responseComplete: HookSlot;
}

export type PromptConcatTool = (hooks: PromptConcatHooks) => void;
