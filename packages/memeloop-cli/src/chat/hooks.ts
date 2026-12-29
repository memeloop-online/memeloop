import { createHookSlot as createCoreHookSlot, type HookSlot as CoreHookSlot } from 'memeloop';
import type { ChatHookContext, ChatLaunchContext } from './types.js';

export type HookSlot = CoreHookSlot<ChatHookContext>;

export function createHookSlot(): HookSlot {
  return createCoreHookSlot<ChatHookContext>();
}

export interface ChatHooks {
  beforeLaunch: CoreHookSlot<ChatLaunchContext>;
  runPrintMode: CoreHookSlot<ChatLaunchContext>;
  initRuntime: HookSlot;
  onProviderMissing: HookSlot;
  beforeTUIRender: HookSlot;
  renderTUI: HookSlot;
  onUserMessage: HookSlot;
  beforeAgentRun: HookSlot;
  onAgentStep: HookSlot;
  afterAgentRun: HookSlot;
  onAgentError: HookSlot;
  afterTUIExit: HookSlot;
}

export function createChatHooks(): ChatHooks {
  return {
    beforeLaunch: createCoreHookSlot<ChatLaunchContext>(),
    runPrintMode: createCoreHookSlot<ChatLaunchContext>(),
    initRuntime: createHookSlot(),
    onProviderMissing: createHookSlot(),
    beforeTUIRender: createHookSlot(),
    renderTUI: createHookSlot(),
    onUserMessage: createHookSlot(),
    beforeAgentRun: createHookSlot(),
    onAgentStep: createHookSlot(),
    afterAgentRun: createHookSlot(),
    onAgentError: createHookSlot(),
    afterTUIExit: createHookSlot(),
  };
}
