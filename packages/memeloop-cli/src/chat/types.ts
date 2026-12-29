import type { AgentLoopGenerator, AgentLoopInput, AgentLoopStep } from 'memeloop';
import { createAgentLoopRunner } from 'memeloop';
import type { NodeConfig } from '../config.js';
import type { NodeRuntimeResult } from '../runtime/nodeRuntime.js';
import type { createTUIDispatcher } from '../tui/index.js';
import type { TUIMessage } from '../tui/types.js';

const DEFAULT_CHAT_DEFINITION_ID = 'memeloop:general-assistant';

export interface ChatOptions {
  model?: string;
  mode?: 'chat' | 'plan' | 'autopilot';
  dataDir?: string;
  config?: NodeConfig;
  print?: boolean;
  prompt?: string;
  localNodeId?: string;
  /** Resume the most recent session */
  continueLast?: boolean;
  /** Resume a specific session by ID */
  resumeSessionId?: string;
}

export interface ChatLaunchContext {
  options: ChatOptions;
  dataDir: string;
}

export interface ChatHookContext extends ChatLaunchContext {
  tui: ReturnType<typeof createTUIDispatcher>;
  runtime?: NodeRuntimeResult;
  /** End the Ink session so launchChat can drain and close the runtime. */
  requestExit?: () => void;
  initialMessages: TUIMessage[];

  // Provider-missing handling
  providerMissingHandled: boolean;
  providerMissingAction: 'retry' | 'continue' | 'exit';

  // Message handling state
  messageHandled: boolean;

  // Agent runtime
  conversationId?: string;
  currentText?: string;
  currentStep?: AgentLoopStep;
  responseContent?: string;
  error?: Error;

  // Print mode
  prompt?: string;
}

export type AgentLoopRunnerFunction = (input: AgentLoopInput) => AgentLoopGenerator;

export async function createCliAgentRunner(
  runtime: NodeRuntimeResult,
  conversationId: string,
  definitionId = DEFAULT_CHAT_DEFINITION_ID,
): Promise<AgentLoopRunnerFunction | undefined> {
  const originNodeId = runtime.context.localNodeId;
  if (!originNodeId) throw new Error('CLI chat requires a local device identity');
  const existing = await runtime.storage.getConversationMeta(conversationId);
  if (!existing?.executionPeerId) {
    await runtime.storage.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: `metadata:${existing ? 'host' : 'create'}:${conversationId}`,
      conversationId,
      originNodeId,
      timestamp: Date.now(),
      patch: {
        ...(!existing ? { title: definitionId, definitionId, isUserInitiated: true } : {}),
        executionPeerId: originNodeId,
      },
    });
  }
  return (await createAgentLoopRunner(runtime.context, { definitionId, conversationId })) ?? undefined;
}

export function hasValidProvider(runtime: NodeRuntimeResult): boolean {
  return Boolean(runtime.context.llmProvider?.model);
}
