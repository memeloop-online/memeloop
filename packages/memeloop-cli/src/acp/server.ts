import { type ConversationHost, serveAgent } from '@memeloop/acp/agent';
import { ToolApprovalBroker } from 'memeloop';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { chatRuntimeOptions } from '../chat/handlers/runtimeInit.js';
import { createCliAgentRunner } from '../chat/types.js';
import { loadConfig } from '../config.js';
import { loadOrCreateDeviceIdentity } from '../deviceNetwork/identity.js';
import { createNodeRuntime } from '../runtime/nodeRuntime.js';
import { forwardTurn } from './turn.js';

async function openRuntime() {
  const config = loadConfig();
  if (!config.providers?.length) throw new Error('Configure a MemeLoop provider first');
  const dataDirectory = join(homedir(), '.memeloop');
  await mkdir(dataDirectory, { recursive: true });
  const localNodeId = (await loadOrCreateDeviceIdentity()).peerId;
  return createNodeRuntime(chatRuntimeOptions({ dataDir: dataDirectory, options: { config, localNodeId, print: true } }));
}

// The CLI runtime uses a process-wide workspace. Never chdir under concurrent turns.
function checkWorkspace(cwd: string) {
  if (relative(process.cwd(), resolve(cwd)) !== '') throw new Error('Launch memeloop acp in the session workspace');
}

export async function serve() {
  let runtime: ReturnType<typeof openRuntime> | undefined;
  const getRuntime = () => runtime ??= openRuntime();
  const host: ConversationHost = {
    async start(cwd) {
      checkWorkspace(cwd);
      const sessionId = 'acp-' + randomUUID();
      if (!await createCliAgentRunner(await getRuntime(), sessionId)) throw new Error('No agent runner');
      return sessionId;
    },
    async resume(id, cwd) {
      checkWorkspace(cwd);
      return /^acp-[0-9a-f-]{36}$/.test(id) && Boolean(await (await getRuntime()).storage.getConversationMeta(id));
    },
    async prompt(turn) {
      const current = await getRuntime();
      // Standalone runners otherwise allocate a private broker we cannot answer.
      const runtimeId = current.context.runtimeId ?? randomUUID();
      const owned = current.context.toolApprovals ? undefined : new ToolApprovalBroker({ runtimeId });
      const toolApprovals = current.context.toolApprovals ?? owned;
      try {
        const context = { ...current.context, runtimeId, toolApprovals };
        const run = await createCliAgentRunner({ ...current, context }, turn.sessionId);
        if (!run) throw new Error('No agent runner');
        return await forwardTurn(turn, run, toolApprovals);
      } finally {
        owned?.dispose();
      }
    },
  };
  const connection = serveAgent(host);
  try {
    await connection.closed;
  } finally {
    if (runtime) await (await runtime).stop();
  }
}
