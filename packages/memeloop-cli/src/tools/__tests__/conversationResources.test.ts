import type { ToolInvocationContext } from 'memeloop';
import { mainConversationSyncStorage } from 'memeloop/device-network/portable';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { ToolRegistry } from '../../runtime/toolRegistry.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { TerminalSessionManager } from '../../terminal/index.js';
import { registerNodeEnvironmentTools } from '../registerNodeEnvironmentTools.js';

it('discovers and changes a project without changing another conversation, a paired host or the process cwd', async () => {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'ml-folders-'));
  const project = join(root, 'project');
  mkdirSync(project);
  const storage = new SQLiteAgentStorage({ filename: ':memory:' });
  const replica = new SQLiteAgentStorage({ filename: ':memory:' });
  const registry = new ToolRegistry();
  const dispose = registerNodeEnvironmentTools(registry, { nodeId: 'cli', storage, fileBaseDir: root, terminalManager: new TerminalSessionManager() });
  const other = new ToolRegistry();
  const disconnect = registerNodeEnvironmentTools(other, { nodeId: 'phone', storage: replica, fileBaseDir: root });
  onTestFinished(() => {
    disconnect();
    dispose();
    replica.close();
    storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const id of ['current', 'other']) {
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      conversationId: id,
      originNodeId: 'cli',
      eventId: `metadata:create:${id}`,
      timestamp: 1,
      patch: { definitionId: 'definition', title: 'Task', isUserInitiated: true },
    });
  }
  const call = async (name: string, input = {}, conversationId = 'current', host = registry) => {
    const tool = host.getTool(name) as (args: object, invocation: ToolInvocationContext) => unknown;
    return tool(input, { conversationId });
  };
  expect(await call('conversation-get')).toMatchObject({ result: { folder: null, wiki: null, defaults: { folder: root } } });
  expect(await call('folder-list')).toMatchObject({ result: { path: root, folders: ['project'] } });
  await call('conversation-update', { folder: project, wiki: 'notes' });
  const notes = { nodeId: 'cli', type: 'wiki', workspaceId: 'notes' };
  const mobile = { ...notes, nodeId: 'phone', name: 'Mobile' };
  const files = { nodeId: 'phone', type: 'folder', path: '/files' };
  const resources = [notes, mobile, files];
  expect(await call('conversation-update', { resources: [...resources, files] })).toEqual({ updated: { resources }, protectedFields: [] });
  expect(await call('conversation-update', { resources })).toEqual({ updated: {}, protectedFields: [] });
  await expect(call('conversation-update', { resources: [{ ...notes, path: '/bad' }], wiki: null })).rejects.toThrow();
  expect(await call('conversation-get', {}, 'other')).not.toHaveProperty('result.resources');
  expect(await call('conversation-get')).toMatchObject({ result: { folder: project, wiki: 'notes' } });
  expect(await call('folder-list')).toMatchObject({ result: { path: project, parent: root } });
  expect(await call('folder-list', {}, 'other')).toMatchObject({ result: { path: root } });
  await call('file-write', { path: 'sample.txt', content: 'local' });
  expect(readFileSync(join(project, 'sample.txt'), 'utf8')).toBe('local');
  const command = { command: process.execPath, args: ['-e', 'process.stdout.write(process.cwd())'] };
  expect(await call('terminal-start', command)).toMatchObject({ stdout: project, exitCode: 0 });
  expect(await call('terminal-start', { ...command, cwd: '..' })).toMatchObject({ stdout: root, exitCode: 0 });
  const sync = async () => {
    const page = await mainConversationSyncStorage(storage).getConversationEventPage('current', { limit: 20, direction: 'forward' });
    await mainConversationSyncStorage(replica).insertEventsIfAbsent(page.items);
  };
  await sync();
  expect(await call('conversation-get', {}, 'current', other)).toMatchObject({
    result: { folder: null, wiki: null, resources, remoteFolder: { nodeId: 'cli', path: project }, remoteWiki: { nodeId: 'cli', workspaceId: 'notes' } },
  });
  await call('conversation-update', { folder: null });
  expect(await call('conversation-get')).toMatchObject({ result: { folder: null, wiki: 'notes', resources } });
  await call('conversation-update', { resources: [mobile, files] });
  await sync();
  expect((await replica.getConversationMeta('current'))?.resources).toEqual([mobile, files]);
  await call('conversation-update', { resources: [] });
  expect(await call('folder-list')).toMatchObject({ result: { path: root } });
  await sync();
  expect(await replica.getConversationMeta('current')).toMatchObject({ folder: null, wiki: { nodeId: 'cli', workspaceId: 'notes' }, resources: [] });
  expect(process.cwd()).toBe(cwd);
});
