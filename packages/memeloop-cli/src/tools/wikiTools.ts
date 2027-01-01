import { createWikiTools, type WikiToolHandlers, type WikiToolName, type WikiToolOptions } from '@memeloop/tiddlywiki';
import type { ConversationTool, ToolOperationEffect } from 'memeloop';
import path from 'node:path';
import type { IWikiManager, TiddlerFields } from '../knowledge/wikiManager.js';
import { disposeOwnedToolRegistrations, type OwnedToolRegistry } from './ownedToolRegistry.js';

const effects = {
  'tiddler-search': 'read',
  'tiddler-read': 'read',
  'tiddler-list': 'read',
  'tiddler-backlinks': 'read',
  'tiddler-recent': 'read',
  'wiki-list': 'read',
  'wiki-create': 'create',
  'tiddler-put': 'update',
  'tiddler-patch': 'update',
  'tiddler-delete': 'delete',
  'wiki-list-plugins': 'execute',
} satisfies Partial<Record<WikiToolName, ToolOperationEffect>>;

export function isCliWikiToolName(name: string): name is keyof typeof effects {
  return Object.hasOwn(effects, name);
}

function summary({ title = '', type = 'text/vnd.tiddlywiki', tags = [] }: TiddlerFields) {
  return { title, type, tags };
}

function cliWikiTools(
  manager: IWikiManager,
  defaultId: string,
  access?: 'read' | 'trusted',
  resolveWiki?: WikiToolOptions['resolveWiki'],
  resolveFolder?: (conversationId?: string) => Promise<string>,
) {
  function workspace(input: { workspaceId?: string }) {
    return input.workspaceId ?? defaultId;
  }
  const handlers: WikiToolHandlers = {
    async 'tiddler-search'(input) {
      const workspaceId = workspace(input);
      if (input.mode && input.mode !== 'keyword') throw new Error('Only keyword search is supported');
      const matches = await manager.search(workspaceId, input.query);
      const tiddlers = matches.slice(0, input.limit ?? 10).map(summary);
      return { workspaceId, query: input.query, count: tiddlers.length, total: matches.length, tiddlers };
    },
    async 'tiddler-read'(input) {
      const workspaceId = workspace(input);
      const tiddler = await manager.getTiddler(workspaceId, input.title);
      return tiddler ? { found: true, workspaceId, tiddler } : { found: false, workspaceId, title: input.title };
    },
    async 'tiddler-list'(input) {
      const workspaceId = workspace(input);
      const { tag, type, prefix = '', offset = 0, limit = 25, fields } = input;
      const matches = (await manager.listTiddlers(workspaceId)).filter(t => t.title?.startsWith(prefix) && (!tag || t.tags?.includes(tag)) && (!type || t.type === type));
      const tiddlers = matches.slice(offset, offset + limit).map(t =>
        fields ? Object.fromEntries(fields.filter(key => Object.hasOwn(t, key)).map(key => [key, t[key]])) : summary(t)
      );
      return { workspaceId, count: tiddlers.length, total: matches.length, tiddlers };
    },
    async 'tiddler-backlinks'(input) {
      const workspaceId = workspace(input);
      const { title, limit = 100 } = input;
      const matches = (await manager.listTiddlers(workspaceId)).filter(t => t.text?.includes(`[[${title}]]`));
      const tiddlers = matches.slice(0, limit).map(summary);
      return { workspaceId, title, count: tiddlers.length, total: matches.length, tiddlers };
    },
    async 'tiddler-recent'(input) {
      const workspaceId = workspace(input);
      const since = input.daysAgo === undefined ? undefined : Date.now() - input.daysAgo * 86_400_000;
      const tiddlers = (await manager.listTiddlers(workspaceId))
        .map(({ title, modified }) => ({ title, modified: modified instanceof Date ? modified.toISOString() : typeof modified === 'string' ? modified : '' }))
        .filter(t => t.title && (since === undefined || Date.parse(t.modified) >= since))
        .sort((a, b) => b.modified.localeCompare(a.modified))
        .slice(0, input.limit ?? 20);
      return { workspaceId, count: tiddlers.length, tiddlers };
    },
    'wiki-list': () => ({
      workspaces: manager.listWorkspaces?.() ?? [{ workspaceId: defaultId, title: defaultId }],
    }),
  };
  if (access === undefined || access === 'trusted') {
    if (manager.createWiki) {
      const create = manager.createWiki.bind(manager);
      handlers['wiki-create'] = async ({ folder }, invocation) =>
        create(resolveFolder && !path.isAbsolute(folder) ? path.resolve(await resolveFolder(invocation?.conversationId), folder) : folder);
    }
    handlers['tiddler-put'] = async input => {
      const workspaceId = workspace(input);
      const { title, text, tags, fields } = input;
      await manager.setTiddler(workspaceId, { type: 'text/vnd.tiddlywiki', modified: new Date(), ...fields, title, text, ...(tags && { tags }) });
      return { ok: true, workspaceId, title };
    };
    if (manager.patchTiddler) {
      const patch = manager.patchTiddler.bind(manager);
      handlers['tiddler-patch'] = async input => {
        const workspaceId = workspace(input);
        await patch(workspaceId, input.title, input.oldString, input.newString);
        return { ok: true, workspaceId, title: input.title };
      };
    }
    if (manager.deleteTiddler) {
      const remove = manager.deleteTiddler.bind(manager);
      handlers['tiddler-delete'] = async input => {
        const workspaceId = workspace(input);
        const deleted = await remove(workspaceId, input.title);
        return { deleted, workspaceId, title: input.title };
      };
    }
    if (manager.listPlugins) {
      const list = manager.listPlugins.bind(manager);
      handlers['wiki-list-plugins'] = async input => {
        const workspaceId = workspace(input);
        const plugins = await list(workspaceId);
        return { workspaceId, count: plugins.length, plugins };
      };
    }
  }
  return createWikiTools({ handlers, resolveWiki, listOptions: ['tag', 'type', 'prefix', 'limit', 'offset', 'fields'] });
}

// The loop retains a structured script payload only for explicit result envelopes.
// Normalize TiddlyWiki Date fields to ISO strings before strict JSON validation.
function wikiResult(value: unknown) {
  return { result: JSON.parse(JSON.stringify(value)) as unknown };
}

/** Scoped alternative for hosts that do not install the ordinary registry tools. */
export function wikiConversationTools(
  manager: IWikiManager,
  workspaceId: string,
  access: 'read' | 'trusted',
  isActive: () => boolean,
  resolveWiki?: WikiToolOptions['resolveWiki'],
): ConversationTool[] {
  return cliWikiTools(manager, workspaceId, access, resolveWiki).map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    async execute(input, invocation) {
      if (!isActive()) throw new Error('Wiki unavailable');
      return wikiResult(await tool.execute(input, invocation));
    },
  }));
}

export function registerWikiTools(
  registry: OwnedToolRegistry,
  manager: IWikiManager,
  defaultWorkspaceId = 'default',
  access?: 'read' | 'trusted',
  resolveWiki?: WikiToolOptions['resolveWiki'],
  resolveFolder?: (conversationId?: string) => Promise<string>,
): () => void {
  const cleanups: Array<() => boolean> = [];
  try {
    for (const tool of cliWikiTools(manager, defaultWorkspaceId, access, resolveWiki, resolveFolder)) {
      const { name, parameters, description } = tool;
      if (!isCliWikiToolName(name)) throw new Error(`Missing CLI Wiki effect for ${name}`);
      cleanups.push(
        registry.registerOwnedTool(name, async (input, invocation) => wikiResult(await tool.execute(input, invocation)), { ...parameters, description }, effects[name]),
      );
    }
  } catch (error) {
    disposeOwnedToolRegistrations(cleanups);
    throw error;
  }
  return () => {
    disposeOwnedToolRegistrations(cleanups);
  };
}
