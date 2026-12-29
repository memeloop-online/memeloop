import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { loadOrCreateDeviceIdentity } from '../deviceNetwork/identity.js';
import { createChatHooks } from './hooks.js';
import type { ChatHookContext, ChatLaunchContext, ChatOptions } from './types.js';

import { registerAgentRunnerHandler } from './handlers/agentRunner.js';
import { registerPrintModeHandler } from './handlers/printMode.js';
import { registerRuntimeInitHandler } from './handlers/runtimeInit.js';
import { registerSessionResumeHandler } from './handlers/sessionResume.js';
import { registerSlashCommandHandler } from './handlers/slashCommands.js';

export type { ChatOptions } from './types.js';

/**
 * Launch one-shot or interactive chat.
 *
 * Main flow — kept intentionally slim. All concrete logic lives in
 * hook handlers registered below.
 */
export async function launchChat(options: ChatOptions = {}): Promise<void> {
  const hooks = createChatHooks();
  const launch: ChatLaunchContext = {
    options: { ...options, config: options.config ?? loadConfig(), localNodeId: options.localNodeId ?? (await loadOrCreateDeviceIdentity()).peerId },
    dataDir: options.dataDir ?? path.join(os.homedir(), '.memeloop'),
  };
  registerPrintModeHandler(hooks);
  mkdirSync(launch.dataDir, { recursive: true });
  await hooks.beforeLaunch.promise(launch);

  if (launch.options.print) {
    await hooks.runPrintMode.promise(launch);
    return;
  }

  // Both the dispatcher and the render handler import Ink and its renderer.
  const [{ createTUIDispatcher }, { registerTUIRenderHandler }] = await Promise.all([
    import('../tui/index.js'),
    import('./handlers/tuiRender.js'),
  ]);
  const context: ChatHookContext = {
    ...launch,
    tui: createTUIDispatcher(),
    runtime: undefined,
    initialMessages: [],
    providerMissingHandled: false,
    providerMissingAction: 'exit',
    messageHandled: false,
  };

  registerRuntimeInitHandler(hooks);
  registerSessionResumeHandler(hooks);
  registerSlashCommandHandler(hooks);
  registerAgentRunnerHandler(hooks);
  registerTUIRenderHandler(hooks);

  try {
    await hooks.initRuntime.promise(context);
    if (!context.runtime) return;
    await context.runtime.backgroundTasks?.restore();
    await hooks.beforeTUIRender.promise(context);
    await hooks.renderTUI.promise(context);
    await hooks.afterTUIExit.promise(context);
  } finally {
    await context.runtime?.stop();
  }
}
