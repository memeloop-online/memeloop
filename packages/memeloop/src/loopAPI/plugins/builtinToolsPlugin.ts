import {
  CONVERSATION_READ_TOOL_ID,
  CONVERSATION_SEND_TOOL_ID,
  conversationReadImpl,
  conversationReadSchema,
  conversationSendImpl,
  conversationSendSchema,
} from '../../tools/builtins/conversationInbox.js';
import {
  GENERATE_IMAGE_TOOL_ID,
  generateImageConfigSchema,
  generateImageImpl,
  UPDATE_AVATAR_TOOL_ID,
  updateAvatarConfigSchema,
  updateAvatarImpl,
} from '../../tools/builtins/imageTools.js';
/**
 * Builtin tool plugins — registers core tools as LoopPlugin entries.
 *
 * Each tool is a separate LoopPlugin that can be overridden by user/host plugins
 * with the same id. The plugin.install callback calls the tool registry to
 * register the tool implementation.
 *
 * These are registered in the loop registry at startup and loaded by
 * `registerBuiltinTools` via plugin discovery.
 */

import type { ToolOperationEffect } from '../../orchestration/resources.js';
import type { IToolRegistry, ToolInvocationContext, WorkflowContext } from '../../types.js';
import type { LoopRegistry } from '../registry.js';
import type { LoopPlugin } from '../types.js';

// ─── Import tool implementations ─────────────────────────────────────

import { ASK_QUESTION_TOOL_ID, askQuestionConfigSchema, askQuestionImpl } from '../../tools/builtins/askQuestion.js';
import { backgroundTools } from '../../tools/builtins/background.js';
import { GOAL_TOOL_ID, goalConfigSchema, goalImpl } from '../../tools/builtins/goal.js';
import { getMcpClientToolId, mcpClientConfigSchema, mcpClientImpl } from '../../tools/builtins/mcpClient.js';
import { getMcpForwardToolId, mcpForwardConfigSchema, mcpForwardImpl } from '../../tools/builtins/mcpForward.js';
import { ORCHESTRATION_TOOL_ID, orchestrationConfigSchema, orchestrationImpl } from '../../tools/builtins/orchestration.js';
import { SUBMIT_ARTIFACT, submitArtifactImpl, submitArtifactSchema } from '../../tools/builtins/submitArtifact.js';
import {
  canRunChildAgent,
  RUN_CHILD_AGENT_DESCRIPTION,
  RUN_CHILD_AGENT_ID,
  runChildAgentConfigSchema,
  runChildAgentImpl,
  runChildAgentParametersFor,
} from '../../tools/builtins/task.js';
import type { BuiltinToolContext, BuiltinToolImpl } from '../../tools/builtins/types.js';
import { RUN_TOOL_SCRIPT_DESCRIPTION, RUN_TOOL_SCRIPT_ID, runToolScriptSchema } from '../../tools/toolScript/schema.js';

// ─── Plugin id constants ───────────────────────────────────────────

export const PLUGIN_MCP_CLIENT = 'builtin:mcp-client';
export const PLUGIN_MCP_FORWARD = 'builtin:mcp-forward';
export const PLUGIN_ORCHESTRATION = 'builtin:orchestration';
export const PLUGIN_RUN_CHILD_AGENT = 'builtin:run-child-agent';
export const PLUGIN_ASK_QUESTION = 'builtin:ask-question';
export const PLUGIN_CONVERSATION_SEND = 'builtin:conversation-send';
export const PLUGIN_CONVERSATION_READ = 'builtin:conversation-inbox-read';
export const PLUGIN_GOAL = 'builtin:goal';
export const PLUGIN_TOOL_SCRIPT = 'builtin:tool-script';
export const PLUGIN_GENERATE_IMAGE = 'builtin:generate-image';
export const PLUGIN_UPDATE_AVATAR = 'builtin:update-avatar';
export const PLUGIN_SUBMIT_ARTIFACT = 'builtin:submit-artifact';

export const BUILTIN_TOOL_PLUGIN_IDS = [
  ...backgroundTools.map(tool => tool.id),
  PLUGIN_MCP_CLIENT,
  PLUGIN_MCP_FORWARD,
  PLUGIN_ORCHESTRATION,
  PLUGIN_RUN_CHILD_AGENT,
  PLUGIN_ASK_QUESTION,
  PLUGIN_GOAL,
  PLUGIN_TOOL_SCRIPT,
  PLUGIN_GENERATE_IMAGE,
  PLUGIN_UPDATE_AVATAR,
  PLUGIN_SUBMIT_ARTIFACT,
  PLUGIN_CONVERSATION_SEND,
  PLUGIN_CONVERSATION_READ,
] as const;

interface BuiltinToolPluginOptions {
  id: string;
  toolId: string;
  schema: unknown;
  schemaForContext?: (context: BuiltinToolContext) => unknown;
  metadata: { displayName: string; description: string };
  implementation: BuiltinToolImpl;
  effect?: ToolOperationEffect;
  available?: (context: BuiltinToolContext) => boolean;
  scriptCallable?: boolean;
}

type RegisterOwnedTool = (
  id: string,
  impl: unknown,
  schema?: unknown,
  effect?: ToolOperationEffect,
) => () => boolean;

interface BuiltinToolRegistry extends Pick<IToolRegistry, 'registerTool' | 'getTool' | 'listTools'> {
  setToolScriptAccess?: IToolRegistry['setToolScriptAccess'];
  unregisterTool?: IToolRegistry['unregisterTool'];
  registerOwnedTool?: RegisterOwnedTool;
}

interface BuiltinToolPluginContext extends WorkflowContext {
  toolRegistry: BuiltinToolRegistry;
}

const MISSING_PLUGIN_PROPERTY = Symbol('missing-plugin-property');

function readPluginProperty(value: object, key: PropertyKey): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return MISSING_PLUGIN_PROPERTY;
  }
}

function isObjectRecord(value: unknown): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasMethod(value: unknown, key: PropertyKey): boolean {
  return isObjectRecord(value) && typeof readPluginProperty(value, key) === 'function';
}

function isBuiltinToolRegistry(value: unknown): value is BuiltinToolRegistry {
  if (!isObjectRecord(value)) return false;
  if (!hasMethod(value, 'registerTool') || !hasMethod(value, 'getTool') || !hasMethod(value, 'listTools')) {
    return false;
  }
  for (const key of ['unregisterTool', 'registerOwnedTool', 'setToolScriptAccess'] as const) {
    const candidate = readPluginProperty(value, key);
    if (candidate === MISSING_PLUGIN_PROPERTY || (candidate !== undefined && typeof candidate !== 'function')) {
      return false;
    }
  }
  return true;
}

function isBuiltinToolPluginContext(value: unknown): value is BuiltinToolPluginContext {
  try {
    if (!isObjectRecord(value)) return false;
    const storage = readPluginProperty(value, 'storage');
    const tools = readPluginProperty(value, 'tools');
    const toolRegistry = readPluginProperty(value, 'toolRegistry');
    return isObjectRecord(storage) && isBuiltinToolRegistry(tools) && isBuiltinToolRegistry(toolRegistry);
  } catch {
    return false;
  }
}

function getToolRegistry(context: { [key: string]: unknown }): BuiltinToolRegistry | undefined {
  const candidate = readPluginProperty(context, 'toolRegistry');
  return isBuiltinToolRegistry(candidate) ? candidate : undefined;
}

function createBuiltinToolPlugin(options: BuiltinToolPluginOptions): LoopPlugin {
  return {
    id: options.id,
    targetLoopId: '*',
    activationScope: 'runtime',
    providedToolIds: [options.toolId],
    install: (context) => {
      if (!isBuiltinToolPluginContext(context)) return undefined;
      const registry = getToolRegistry(context);
      if (!registry) return undefined;

      const builtinContext: BuiltinToolContext = context;
      if (options.available && !options.available(builtinContext)) return undefined;
      const schema = options.schemaForContext?.(builtinContext) ?? options.schema;
      const implementation = (
        arguments_: Record<string, unknown>,
        invocation?: ToolInvocationContext,
      ) =>
        options.implementation(arguments_, {
          ...builtinContext,
          operationSignal: invocation?.signal ?? builtinContext.operationSignal,
          activeToolConversationId: invocation?.conversationId ??
            builtinContext.activeToolConversationId,
          activeToolRunId: invocation?.runId ?? builtinContext.activeToolRunId,
          activeToolCallId: invocation?.toolCallId ?? builtinContext.activeToolCallId,
        });
      const unregisterTool = registry.registerOwnedTool
        ? registry.registerOwnedTool(
          options.toolId,
          implementation,
          schema,
          options.effect,
        )
        : (() => {
          registry.registerTool(options.toolId, implementation, schema, options.effect);
          return () =>
            registry.getTool(options.toolId) === implementation &&
            registry.unregisterTool?.(options.toolId) === true;
        })();
      let unregisterSchema: (() => boolean) | undefined;
      try {
        if (options.scriptCallable) registry.setToolScriptAccess?.(options.toolId, true);
        if (builtinContext.toolSchemas?.getToolParameterSchema(options.toolId) === undefined) {
          unregisterSchema = builtinContext.toolSchemas?.registerOwnedToolParameterSchema(
            options.toolId,
            schema,
            options.metadata,
          );
        }
      } catch (error) {
        unregisterTool();
        throw error;
      }
      return () => {
        unregisterSchema?.();
        unregisterTool();
      };
    },
  };
}

// A prompt hook can own a call without exposing a JS handler. Do not bypass
// its approval, persistence or durable yield by installing a script handler.
function ownedByPromptHook({ tools }: BuiltinToolContext, name: string): boolean {
  return tools.hasTool?.(name) === true && tools.getTool(name) === undefined;
}

const builtinToolPlugins: LoopPlugin[] = [
  ...backgroundTools.map(createBuiltinToolPlugin),
  createBuiltinToolPlugin({
    id: PLUGIN_SUBMIT_ARTIFACT,
    scriptCallable: true,
    available: context => Boolean(context.importArtifact || context.imageTools),
    toolId: SUBMIT_ARTIFACT,
    effect: 'update',
    schema: submitArtifactSchema,
    metadata: { displayName: 'Share file', description: 'Deliver an image, video, HTML report or other file to the user as a chat attachment, not just a local path.' },
    implementation: submitArtifactImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_GENERATE_IMAGE,
    scriptCallable: true,
    available: context => Boolean(context.imageTools),
    toolId: GENERATE_IMAGE_TOOL_ID,
    schema: generateImageConfigSchema,
    metadata: { displayName: 'Generate Image', description: 'Generate images or edit conversation image attachments. Returns persistent image attachments.' },
    implementation: generateImageImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_UPDATE_AVATAR,
    scriptCallable: true,
    available: context => Boolean(context.imageTools),
    toolId: UPDATE_AVATAR_TOOL_ID,
    effect: 'update',
    schema: updateAvatarConfigSchema,
    metadata: { displayName: 'Update Avatar', description: 'Use an image attachment as this conversation agent’s avatar.' },
    implementation: updateAvatarImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_CONVERSATION_SEND,
    available: context => typeof context.conversationInbox?.send === 'function',
    scriptCallable: true,
    toolId: CONVERSATION_SEND_TOOL_ID,
    effect: 'update',
    schema: conversationSendSchema,
    metadata: {
      displayName: 'Send conversation message',
      description: 'Send a message to an existing conversation accessible to this user. Busy recipients receive it in their next inbox batch.',
    },
    implementation: conversationSendImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_CONVERSATION_READ,
    available: context => typeof context.conversationInbox?.readMessages === 'function',
    scriptCallable: true,
    toolId: CONVERSATION_READ_TOOL_ID,
    effect: 'read',
    schema: conversationReadSchema,
    metadata: { displayName: 'Read conversation messages', description: 'Read a bounded window of actual history from an accessible conversation using source message IDs.' },
    implementation: conversationReadImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_MCP_CLIENT,
    scriptCallable: true,
    available: context => typeof context.mcpCallRemote === 'function',
    toolId: getMcpClientToolId(),
    schema: mcpClientConfigSchema,
    metadata: {
      displayName: 'MCP Client',
      description: 'Call a tool on a remote MCP server (transparent proxy). Requires nodeId, serverName, toolName, and optional args.',
    },
    implementation: mcpClientImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_MCP_FORWARD,
    scriptCallable: true,
    available: context => typeof context.getPeers === 'function' && typeof context.sendRpcToNode === 'function',
    toolId: getMcpForwardToolId(),
    schema: mcpForwardConfigSchema,
    metadata: {
      displayName: 'MCP Forward',
      description: "Discover MCP servers and tools on connected nodes. Use action='list' for nodes with servers, action='listTools' for all available tools.",
    },
    implementation: mcpForwardImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_ORCHESTRATION,
    available: context => Boolean(context.orchestration),
    toolId: ORCHESTRATION_TOOL_ID,
    schema: orchestrationConfigSchema,
    metadata: {
      displayName: 'Orchestration',
      description: 'Discover and manage declarative resources through the policy-scoped orchestration manager.',
    },
    implementation: orchestrationImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_RUN_CHILD_AGENT,
    available: context => canRunChildAgent(context) && !ownedByPromptHook(context, RUN_CHILD_AGENT_ID),
    scriptCallable: true,
    toolId: RUN_CHILD_AGENT_ID,
    schema: runChildAgentConfigSchema,
    schemaForContext: runChildAgentParametersFor,
    metadata: {
      displayName: 'Run child agent',
      description: RUN_CHILD_AGENT_DESCRIPTION,
    },
    implementation: runChildAgentImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_ASK_QUESTION,
    available: context =>
      typeof context.questionWaits?.waitForQuestionAnswer === 'function' && typeof context.notifyAskQuestion === 'function' &&
      !ownedByPromptHook(context, ASK_QUESTION_TOOL_ID),
    scriptCallable: true,
    toolId: ASK_QUESTION_TOOL_ID,
    schema: askQuestionConfigSchema,
    metadata: {
      displayName: 'Ask Question',
      description: 'Ask the user in this conversation and wait for one answer. Supports text, single-select, multi-select and an optional timeoutMs.',
    },
    implementation: askQuestionImpl,
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_TOOL_SCRIPT,
    toolId: RUN_TOOL_SCRIPT_ID,
    schema: runToolScriptSchema,
    metadata: { displayName: 'Run tool script', description: RUN_TOOL_SCRIPT_DESCRIPTION },
    implementation: async () => ({ error: 'run-tool-script requires an active agent tool-loop turn' }),
    effect: 'execute',
  }),
  createBuiltinToolPlugin({
    id: PLUGIN_GOAL,
    available: context => Boolean(context.goals),
    scriptCallable: true,
    toolId: GOAL_TOOL_ID,
    effect: 'update',
    schema: goalConfigSchema,
    metadata: {
      displayName: 'Goal',
      description: 'Read the active goal, complete it with verification evidence, or report the specific reason further progress needs user input.',
    },
    implementation: goalImpl,
  }),
];

export function getBuiltinToolPlugins(): LoopPlugin[] {
  return builtinToolPlugins;
}

/** Register all builtin tool plugins with the loop registry. */
export function registerBuiltinToolPlugins(loopRegistry: LoopRegistry): void {
  for (const plugin of builtinToolPlugins) {
    if (loopRegistry.getPlugin(plugin.id)) continue;
    loopRegistry.registerPlugin(plugin);
  }
}
