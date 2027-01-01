/**
 * Wiki manager using the tiddlywiki npm package: boot wiki from path, use Wiki API for get/set/list/search.
 * Uses a package-owned structural field type so public declarations do not
 * force consumers to install TiddlyWiki's incomplete ambient type bundle.
 * Ordinary reads never initialize a Wiki. Only a put or explicit instance request can create default.
 */
import type { WikiContributions, WikiInstance, WikiProviderHost } from '@memeloop/tiddlywiki';
import { bootWiki, openWikiFileSystem } from '@memeloop/tiddlywiki/node';
import { type AgentDefinition, type MemeLoopLogger, validateAgentDefinition } from 'memeloop';
import fs from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';
import type { NodeConfig } from '../config.js';
import { wikiConversationTools } from '../tools/wikiTools.js';
import { initializeWiki, isWikiFolder, resolveWikiFolder } from './wikiFolder.js';

/** Minimal stable TiddlyWiki field surface exposed by the CLI runtime API. */
export interface TiddlerFields {
  title?: string;
  text?: string;
  type?: string;
  tags?: string[];
  [fieldName: string]: unknown;
}

/** Wiki tiddlers tagged with this are parsed as JSON {@link AgentDefinition}. */
export const MEMELOOP_AGENT_DEFINITION_TAG = '$:/tags/MemeLoop/AgentDefinition';

export type WikiHost = WikiContributions & { providers?: WikiProviderHost };
type WikiAccess = NonNullable<NodeConfig['wikiAccess']>;

export interface IWikiManager {
  /** Discovery only. The manager resolves individual IDs when reading or writing. */
  listWorkspaces?(): readonly { workspaceId: string; title: string }[];
  createWiki?(folder: string): Promise<{ workspaceId: string; title: string }>;
  /** Use the live local TW instance for the duration of a request. */
  withWikiInstance?<T>(wikiId: string, use: (instance: TiddlyWikiInstance) => T | Promise<T>): Promise<T>;
  /** Optional for embedders that provide only storage or supply their own runtime host. */
  getWikiHost?(wikiId: string, access: WikiAccess): Promise<WikiHost | undefined>;
  getTiddler(wikiId: string, title: string): Promise<TiddlerFields | null>;
  setTiddler(wikiId: string, tiddler: TiddlerFields): Promise<void>;
  patchTiddler?(wikiId: string, title: string, oldString: string, newString: string): Promise<void>;
  deleteTiddler?(wikiId: string, title: string): Promise<boolean>;
  listPlugins?(wikiId: string): Promise<TiddlerFields[]>;
  listTiddlers(wikiId: string, filter?: { tag?: string; type?: string }): Promise<TiddlerFields[]>;
  search(wikiId: string, query: string): Promise<TiddlerFields[]>;
  /** Tiddlers with tag {@link MEMELOOP_AGENT_DEFINITION_TAG}：正文为 AgentDefinition JSON。 */
  listAgentDefinitionsFromWiki(wikiId: string): Promise<AgentDefinition[]>;
  /** 丢弃已 boot 的 Wiki 实例（文件变更后应在重新加载前调用）。 */
  clearWikiCache(wikiId?: string): void;
}

export interface WikiManagerOptions {
  logger?: Pick<MemeLoopLogger, 'warn'>;
  /** Private CLI storage, without plugin or hook discovery. */
  agentWiki?: boolean;
}

export type TiddlyWikiInstance = WikiInstance & {
  wiki: { search(query: string, options: { field: string[] }): string[] };
};

function tiddlerToFields(tiddler: { fields: TiddlerFields }, title: string): TiddlerFields {
  // TW modules run in another realm. Core only accepts host-realm JSON values.
  const f: TiddlerFields = Object.fromEntries(
    Object.entries(tiddler.fields).flatMap(([key, value]) => {
      if (value === undefined) return [];
      return [[key, types.isDate(value) ? value.toISOString() : Array.isArray(value) ? Array.from(value) : value]];
    }),
  );
  if (!f.title) f.title = title;
  if (!f.type) f.type = 'text/vnd.tiddlywiki';
  return f;
}

interface CachedWiki {
  workspaceId: string;
  instance: Promise<TiddlyWikiInstance>;
  files?: ReturnType<typeof openWikiFileSystem>;
  pending: Promise<void>;
  hosts: Partial<Record<WikiAccess, Promise<WikiHost | undefined>>>;
}

export class TiddlyWikiWikiManager implements IWikiManager {
  private readonly basePath: string;
  private readonly cache = new Map<string, CachedWiki>();
  private readonly dataHosts = new Map<WikiAccess, WikiHost>();
  private readonly logger?: Pick<MemeLoopLogger, 'warn'>;
  private readonly agentWiki: boolean;

  constructor(basePath: string, options?: WikiManagerOptions) {
    this.logger = options?.logger;
    this.agentWiki = options?.agentWiki === true;
    this.basePath = path.resolve(basePath);
  }

  listWorkspaces() {
    const ids = new Set<string>();
    if (fs.existsSync(this.basePath)) {
      for (const entry of fs.readdirSync(this.basePath, { withFileTypes: true })) {
        if (entry.isDirectory() && isWikiFolder(path.join(this.basePath, entry.name))) ids.add(entry.name);
      }
    }
    for (const id of this.cache.keys()) ids.add(id);
    return Array.from(ids, workspaceId => ({ workspaceId, title: path.basename(workspaceId) }));
  }

  async createWiki(folder: string) {
    const entry = this.getWiki(folder, 'create');
    if (!entry) throw new Error('Wiki unavailable');
    await entry.instance;
    return { workspaceId: entry.workspaceId, title: path.basename(entry.workspaceId) };
  }

  private getWiki(wikiId: string, mode: 'open' | 'put' | 'create' = 'open'): CachedWiki | undefined {
    const cached = this.cache.get(wikiId);
    if (cached) return cached;
    const { directory, workspaceId } = resolveWikiFolder(this.basePath, wikiId);
    const existing = this.cache.get(workspaceId);
    if (existing) return existing;
    if (!isWikiFolder(directory)) {
      if (mode !== 'create' && !(mode === 'put' && wikiId === 'default')) return undefined;
      initializeWiki(directory);
    }
    const instance = bootWiki({ path: directory, filesystem: true }).then(tw => {
      if (this.cache.get(workspaceId) !== entry) throw new Error('Wiki unavailable');
      entry.files = openWikiFileSystem(tw, { watch: true });
      return tw as TiddlyWikiInstance;
    });
    const entry: CachedWiki = { workspaceId, instance, hosts: {}, pending: Promise.resolve() };
    this.cache.set(workspaceId, entry);
    void instance.catch(() => {
      if (this.cache.get(workspaceId) === entry) this.cache.delete(workspaceId);
    });
    return entry;
  }

  private async withWiki<T>(
    wikiId: string,
    use: (instance: TiddlyWikiInstance, files: ReturnType<typeof openWikiFileSystem>) => T | Promise<T>,
    missing?: T,
    mode: 'open' | 'put' = 'open',
  ): Promise<T> {
    const entry = this.getWiki(wikiId, mode);
    if (!entry) {
      if (missing !== undefined) return missing;
      throw new Error('Wiki unavailable');
    }
    // One operation at a time per live Wiki. In particular, a second save
    // must see the first save's boot.files entry before TW chooses a path.
    const result = entry.pending.then(async () => {
      const instance = await entry.instance;
      const files = entry.files;
      if (!files || this.cache.get(entry.workspaceId) !== entry) throw new Error('Wiki unavailable');
      await files.refresh();
      if (this.cache.get(entry.workspaceId) !== entry) throw new Error('Wiki unavailable');
      return use(instance, files);
    });
    entry.pending = result.then(() => {}, () => {});
    return result;
  }

  withWikiInstance<T>(wikiId: string, use: (instance: TiddlyWikiInstance) => T | Promise<T>): Promise<T> {
    return this.withWiki(wikiId, instance => use(instance), undefined, 'put');
  }

  async getWikiHost(wikiId: string, access: WikiAccess = 'read'): Promise<WikiHost | undefined> {
    const mode = access === 'trusted' ? 'trusted' : 'read';
    const entry = this.agentWiki ? undefined : this.getWiki(wikiId);
    if (!entry) {
      if (wikiId !== 'default') return undefined;
      // Direct manager hosts can offer ordinary tools before the first write.
      const cached = this.dataHosts.get(mode);
      if (cached) return cached;
      const isActive = (): boolean => this.dataHosts.get(mode) === host;
      const knowledge = wikiConversationTools(this, wikiId, mode, isActive);
      const host: WikiHost = {
        resolveConversationTools: async () => isActive() ? knowledge : [],
        resolveWorkflowHookHandlers: async () => [],
      };
      this.dataHosts.set(mode, host);
      return host;
    }
    return entry.hosts[mode] ??= entry.instance.then(async instance => {
      const { createWikiHost } = await import('@memeloop/tiddlywiki');
      const { workspaceId } = entry;
      const isActive = () => this.cache.get(workspaceId) === entry;
      if (!isActive()) return undefined;
      const host = createWikiHost({ instance, workspaceId, access: mode, isActive });
      const knowledge = wikiConversationTools(this, workspaceId, mode, isActive);
      return {
        resolveConversationTools: async (conversationId, runId) => {
          if (!isActive()) return [];
          const contributions = await this.withWiki(workspaceId, () => host.resolveConversationTools(conversationId, runId));
          if (!isActive()) return [];
          return [
            ...knowledge,
            ...contributions.map(tool => ({
              ...tool,
              execute: async (...parameters: Parameters<typeof tool.execute>) => {
                if (!isActive()) throw new Error('Wiki unavailable');
                return this.withWiki(workspaceId, () => tool.execute(...parameters));
              },
            })),
          ];
        },
        resolveWorkflowHookHandlers: async scope => isActive() ? this.withWiki(workspaceId, () => host.resolveWorkflowHookHandlers(scope)) : [],
        providers: host.providers,
      } satisfies WikiHost;
    });
  }

  clearWikiCache(wikiId?: string): void {
    if (wikiId && path.isAbsolute(wikiId)) wikiId = resolveWikiFolder(this.basePath, wikiId).workspaceId;
    if (wikiId === undefined || wikiId === 'default') this.dataHosts.clear();
    if (wikiId === undefined) {
      for (const entry of this.cache.values()) entry.files?.close();
      this.cache.clear();
    } else {
      this.cache.get(wikiId)?.files?.close();
      this.cache.delete(wikiId);
    }
  }

  async getTiddler(wikiId: string, title: string): Promise<TiddlerFields | null> {
    return this.withWiki(wikiId, ({ wiki }) => {
      const tiddler = wiki.getTiddler(title);
      return tiddler ? tiddlerToFields(tiddler, title) : null;
    }, null);
  }

  async setTiddler(wikiId: string, tiddler: TiddlerFields): Promise<void> {
    if (!tiddler.title?.trim()) throw new Error('Expected a tiddler title');
    if (this.agentWiki && (tiddler['module-type'] || tiddler['plugin-type'])) throw new Error('Agent Wiki notes cannot install modules or plugins');
    return this.withWiki(wikiId, ($tw, files) => files.save(new $tw.Tiddler(tiddler)), undefined, 'put');
  }

  async patchTiddler(wikiId: string, title: string, oldString: string, newString: string): Promise<void> {
    return this.withWiki(wikiId, ($tw, files) => {
      const original = $tw.wiki.getTiddler(title);
      const text = original?.fields.text;
      if (!original || typeof text !== 'string' || !oldString) throw new Error('Expected an existing text tiddler and nonempty oldString');
      const start = text.indexOf(oldString);
      if (start < 0 || text.indexOf(oldString, start + 1) !== -1) throw new Error('oldString must match exactly once');
      const updated = text.slice(0, start) + newString + text.slice(start + oldString.length);
      return files.save(new $tw.Tiddler({ ...original.fields, title, text: updated, modified: new Date() }));
    });
  }

  async deleteTiddler(wikiId: string, title: string): Promise<boolean> {
    return this.withWiki(wikiId, ($tw, files) => {
      if (!$tw.wiki.tiddlerExists(title)) return false;
      return files.remove(title);
    }, false);
  }

  async listPlugins(wikiId: string): Promise<TiddlerFields[]> {
    return this.withWiki(wikiId, ({ wiki }) => {
      // A plugin is identified by its fields, not a title prefix. Most live in the system namespace.
      return Array.from(wiki.filterTiddlers('[all[tiddlers]type[application/json]plugin-type[plugin]sort[title]]')).flatMap(title => {
        const tiddler = wiki.getTiddler(title);
        if (!tiddler || tiddler.isDraft()) return [];
        const { version, author } = tiddler.fields;
        return [{ title, ...(typeof version === 'string' && { version }), ...(typeof author === 'string' && { author }) }];
      });
    }, []);
  }

  async listTiddlers(
    wikiId: string,
    filter?: { tag?: string; type?: string },
  ): Promise<TiddlerFields[]> {
    return this.withWiki(wikiId, ({ wiki }) =>
      Array.from(wiki.filterTiddlers('[all[tiddlers]!is[system]sort[title]]')).flatMap(title => {
        const tiddler = wiki.getTiddler(title);
        if (!tiddler) return [];
        const fields = tiddlerToFields(tiddler, title);
        if (filter?.tag && !fields.tags?.includes(filter.tag)) return [];
        if (filter?.type && fields.type !== filter.type) return [];
        return [fields];
      }), []);
  }

  async search(wikiId: string, query: string): Promise<TiddlerFields[]> {
    // Keep untrusted keywords out of the filter grammar.
    return this.withWiki(wikiId, ({ wiki }) =>
      Array.from(wiki.search(query, { field: ['title', 'text', 'tags'] })).flatMap(title => {
        if (title.startsWith('$:/')) return [];
        const tiddler = wiki.getTiddler(title);
        return tiddler ? [tiddlerToFields(tiddler, title)] : [];
      }), []);
  }

  async listAgentDefinitionsFromWiki(wikiId: string): Promise<AgentDefinition[]> {
    const all = await this.listTiddlers(wikiId);
    const out: AgentDefinition[] = [];
    for (const t of all) {
      const tags = t.tags;
      const hasTag = Array.isArray(tags) && tags.includes(MEMELOOP_AGENT_DEFINITION_TAG);
      if (!hasTag) continue;
      const text = typeof t.text === 'string' ? t.text : '';
      if (!text.trim()) continue;
      try {
        out.push(validateAgentDefinition(JSON.parse(text)));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.logger?.warn?.(`wiki agent definition tiddler '${t.title ?? '<untitled>'}' contains invalid JSON: ${detail}`, error);
      }
    }
    return out;
  }
}
