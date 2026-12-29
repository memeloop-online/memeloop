import path from 'node:path';
import { createInterface } from 'node:readline';
import { createUnconfiguredLLMProvider } from '../../providers/unconfiguredProvider.js';
import { createNodeRuntime } from '../../runtime/nodeRuntime.js';
import { TerminalSessionManager } from '../../terminal/index.js';
import type { ChatHooks } from '../hooks.js';
import type { ChatHookContext, ChatLaunchContext } from '../types.js';

function askProviderNotFound(providerName: string): Promise<'config' | 'exit'> {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const label = providerName ? `"${providerName}"` : 'default';
    console.log(`\n⚠️  No LLM provider found for ${label}.`);
    console.log(`   Run "memeloop config" to add a provider.\n`);
    rl.question('   Open configuration TUI now? [Y/n] ', (answer: string) => {
      rl.close();
      const trimmed = answer.trim().toLowerCase();
      if (trimmed === '' || trimmed === 'y' || trimmed === 'yes') {
        resolve('config');
      } else {
        console.log('   Skipping. Run memeloop config later to configure a provider.\n');
        resolve('exit');
      }
    });
  });
}

export function registerRuntimeInitHandler(hooks: ChatHooks) {
  hooks.initRuntime.tapAsync('default', (context, callback) => {
    void initRuntime(context).then(() => {
      callback();
    }, callback);
  });
}

export function chatRuntimeOptions(context: ChatLaunchContext) {
  const { config, localNodeId, print } = context.options;
  return {
    localNodeId: localNodeId ?? (print ? 'memeloop-cli-print' : 'memeloop-cli'),
    dataDir: context.dataDir,
    config,
    allowBackgroundTasks: !print,
    terminalManager: new TerminalSessionManager(),
    wikiBasePath: config?.wikiPath ? path.resolve(config.wikiPath) : undefined,
    wikiAgentDefinitionWikiIds: config?.wikiAgentDefinitionWikiIds,
  };
}

async function initRuntime(context: ChatHookContext): Promise<void> {
  while (true) {
    try {
      context.runtime = await createNodeRuntime(chatRuntimeOptions(context));
      return;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('Provider not found')) {
        const providerName = message.replace('Provider not found: ', '').trim();
        const answer = await askProviderNotFound(providerName);

        if (answer === 'config') {
          try {
            const { launchConfigTUI } = await import('../../providers/ConfigTUI.js');
            await launchConfigTUI();
            continue;
          } catch (configError: unknown) {
            const message_ = configError instanceof Error ? configError.message : String(configError);
            console.error('[memeloop] Config TUI failed:', message_);
          }
          continue;
        }

        // User declined — create runtime with placeholder provider
        context.runtime = await createNodeRuntime({
          ...chatRuntimeOptions(context),
          llmProvider: createUnconfiguredLLMProvider(),
        });
        context.providerMissingHandled = true;
        context.providerMissingAction = 'continue';
        return;
      }
      throw error;
    }
  }
}
