import { createHookSlot as createCoreHookSlot, type HookSlot as CoreHookSlot } from 'memeloop';
import type { ChatHookContext } from './types.js';

export type HookSlot = CoreHookSlot<ChatHookContext>;

export function createHookSlot(): HookSlot {
  return createCoreHookSlot<ChatHookContext>();
}

export interface ChatHooks {
  beforeLaunch: HookSlot;
  runPrintMode: HookSlot;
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
    beforeLaunch: createHookSlot(),
    runPrintMode: createHookSlot(),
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
