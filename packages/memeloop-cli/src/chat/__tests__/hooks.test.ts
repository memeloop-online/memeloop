import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { TerminalSessionManager } from '../../terminal/index.js';
import { createTUIDispatcher } from '../../tui/TUIApp.js';
import { registerAgentRunnerHandler } from '../handlers/agentRunner.js';
import { chatRuntimeOptions } from '../handlers/runtimeInit.js';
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
  it.each([false, true])('passes the configured tools, wiki and terminal to local chat (print=%s)', print => {
    const context = chatContext();
    const config = { tools: { blocklist: ['terminal-start'] }, wikiPath: 'fixture-wikis', wikiAgentDefinitionWikiIds: ['work'] };
    context.options = { print, config };
    expect(chatRuntimeOptions(context)).toMatchObject({
      localNodeId: print ? 'memeloop-cli-print' : 'memeloop-cli',
      allowBackgroundTasks: !print,
      config,
      terminalManager: expect.any(TerminalSessionManager),
      wikiBasePath: path.resolve('fixture-wikis'),
      wikiAgentDefinitionWikiIds: ['work'],
    });
    context.options = { print, config: {} };
    expect(chatRuntimeOptions(context).wikiBasePath).toBeUndefined();
  });

  it('makes only visible assistant text available to interactive chat hooks', async () => {
    const hooks = createChatHooks();
    registerAgentRunnerHandler(hooks);
    const context = chatContext();
    for (const data of [
      'Hello',
      { type: 'text-delta', id: 'greeting', text: ' Wiki' },
      { type: 'reasoning-delta', text: 'private' },
      { role: 'assistant', content: '!' },
      { role: 'user', content: 'prompt' },
      { toolCallId: 'abc', content: 'raw result' },
    ]) {
      context.currentStep = { type: 'message', data };
      await hooks.onAgentStep.promise(context);
    }
    expect(context.responseContent).toBe('Hello Wiki!');
  });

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
