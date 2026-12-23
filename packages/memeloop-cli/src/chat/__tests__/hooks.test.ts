import { describe, expect, it, vi } from 'vitest';

import { createTUIDispatcher } from '../../tui/TUIApp.js';
import { registerAgentRunnerHandler } from '../handlers/agentRunner.js';
import { createChatHooks } from '../hooks.js';
import type { ChatHookContext } from '../types.js';

function chatContext(): ChatHookContext {
  return {
    options: {},
    dataDir: '',
    tui: createTUIDispatcher(),
    initialMessages: [],
    providerMissingHandled: false,
    providerMissingAction: 'continue',
    messageHandled: false,
  };
}

describe('chat hooks', () => {
  it('propagates a permission failure forwarded by the default agent step callback', async () => {
    const hooks = createChatHooks();
    registerAgentRunnerHandler(hooks);
    const context = chatContext();
    const error = new Error('permission prompt failed');
    context.currentStep = { type: 'permission_request', data: { requestId: 'test' } };
    vi.spyOn(context.tui, 'waitForPermission').mockRejectedValue(error);
    const next = vi.fn((_context: ChatHookContext, done: () => void) => {
      done();
    });
    hooks.onAgentStep.tapAsync('next', next);

    await expect(hooks.onAgentStep.promise(context)).rejects.toBe(error);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects when an async tap throws before calling back', async () => {
    const hooks = createChatHooks();
    const error = new Error('init failed');
    hooks.initRuntime.tapAsync('fail', async () => {
      await Promise.resolve();
      throw error;
    });

    await expect(hooks.initRuntime.promise(chatContext())).rejects.toBe(error);
  });
});
