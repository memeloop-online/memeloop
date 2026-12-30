/**
 * Wiki manager using the tiddlywiki npm package: boot wiki from path, use Wiki API for get/set/list/search.
 * Uses a package-owned structural field type so public declarations do not
 * force consumers to install TiddlyWiki's incomplete ambient type bundle.
 * Wiki folder must exist and contain tiddlywiki.info (e.g. created with `npx tiddlywiki <path> --init`).
 */
import type { WikiContributions, WikiInstance, WikiProviderHost } from '@memeloop/tiddlywiki';
import { type AgentDefinition, type MemeLoopLogger, validateAgentDefinition } from 'memeloop';
import fs from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';
import type { NodeConfig } from '../config.js';
import { wikiConversationTools } from '../tools/wikiTools.js';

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
  /** Optional for embedders that provide only storage or supply their own runtime host. */
  getWikiHost?(wikiId: string, access: WikiAccess): Promise<WikiHost | undefined>;
  getTiddler(wikiId: string, title: string): Promise<TiddlerFields | null>;
  setTiddler(wikiId: string, tiddler: TiddlerFields): Promise<void>;
  patchTiddler?(wikiId: string, title: string, oldString: string, newString: string): Promise<void>;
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
}

type TiddlyWikiInstance = WikiInstance & {
  Tiddler: new(fields: TiddlerFields) => unknown;
  wiki: { search(query: string, options: { field: string[] }): string[] };
};

function isWikiFolder(directory: string): boolean {
  return fs.lstatSync(path.join(directory, 'tiddlywiki.info'), { throwIfNoEntry: false })?.isFile() === true;
}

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
  instance: Promise<TiddlyWikiInstance>;
  hosts: Partial<Record<WikiAccess, Promise<WikiHost | undefined>>>;
}

export class TiddlyWikiWikiManager implements IWikiManager {
  private readonly cache = new Map<string, CachedWiki>();
  private readonly logger?: Pick<MemeLoopLogger, 'warn'>;

  constructor(private basePath: string, options?: WikiManagerOptions) {
    this.logger = options?.logger;
  }

  listWorkspaces() {
    if (!fs.existsSync(this.basePath)) return [];
    return fs.readdirSync(this.basePath, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && isWikiFolder(path.join(this.basePath, entry.name)))
      .map(({ name }) => ({ workspaceId: name, title: name }));
  }

  private wikiPath(wikiId: string): string {
    const resolved = path.resolve(this.basePath, wikiId);
    const base = path.resolve(this.basePath);
    const relative = path.relative(base, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('wikiId escapes base path');
    }
    return resolved;
  }

  private getWiki(wikiId: string): CachedWiki | undefined {
    let entry = this.cache.get(wikiId);
    if (!entry) {
      const wikiPath = this.wikiPath(wikiId);
      if (path.basename(wikiPath) !== wikiId || !fs.lstatSync(wikiPath, { throwIfNoEntry: false })?.isDirectory() || !isWikiFolder(wikiPath)) return undefined;
      const instance = import('@memeloop/tiddlywiki/node').then(({ bootWiki }) => bootWiki({ path: wikiPath }) as Promise<TiddlyWikiInstance>);
      entry = { instance, hosts: {} };
      this.cache.set(wikiId, entry);
    }
    return entry;
  }

  private async withWiki<T>(wikiId: string, use: (instance: TiddlyWikiInstance) => T): Promise<T> {
    const entry = this.getWiki(wikiId);
    if (!entry) throw new Error('Wiki unavailable');
    const instance = await entry.instance;
    if (this.cache.get(wikiId) !== entry) throw new Error('Wiki unavailable');
    return use(instance);
  }

  async getWikiHost(wikiId: string, access: WikiAccess = 'read'): Promise<WikiHost | undefined> {
    const entry = this.getWiki(wikiId);
    if (!entry) return undefined;
    const mode = access === 'trusted' ? 'trusted' : 'read';
    return entry.hosts[mode] ??= entry.instance.then(async instance => {
      const { createWikiHost } = await import('@memeloop/tiddlywiki');
      const isActive = () => this.cache.get(wikiId) === entry;
      if (!isActive()) return undefined;
      const host = createWikiHost({ instance, workspaceId: wikiId, access: mode, isActive });
      const knowledge = wikiConversationTools(this, wikiId, mode, isActive);
      return {
        async resolveConversationTools(conversationId, runId) {
          const contributions = await host.resolveConversationTools(conversationId, runId);
          return isActive() ? [...knowledge, ...contributions] : [];
        },
        resolveWorkflowHookHandlers: host.resolveWorkflowHookHandlers,
        providers: host.providers,
      } satisfies WikiHost;
    });
  }

  clearWikiCache(wikiId?: string): void {
    if (wikiId === undefined) {
      this.cache.clear();
    } else {
      this.cache.delete(wikiId);
    }
  }

  async getTiddler(wikiId: string, title: string): Promise<TiddlerFields | null> {
    return this.withWiki(wikiId, ({ wiki }) => {
      const tiddler = wiki.getTiddler(title);
      return tiddler ? tiddlerToFields(tiddler, title) : null;
    });
  }

  async setTiddler(wikiId: string, tiddler: TiddlerFields): Promise<void> {
    return this.withWiki(wikiId, $tw => {
      $tw.wiki.addTiddler(new $tw.Tiddler({ ...tiddler, title: tiddler.title ?? '' }));
    });
  }

  async patchTiddler(wikiId: string, title: string, oldString: string, newString: string): Promise<void> {
    return this.withWiki(wikiId, $tw => {
      // Check and update the same live tiddler without yielding between the read and write.
      const original = $tw.wiki.getTiddler(title);
      const text = original?.fields.text;
      if (!original || typeof text !== 'string' || !oldString) throw new Error('Expected an existing text tiddler and nonempty oldString');
      const start = text.indexOf(oldString);
      if (start < 0 || text.indexOf(oldString, start + 1) !== -1) throw new Error('oldString must match exactly once');
      const updated = text.slice(0, start) + newString + text.slice(start + oldString.length);
      $tw.wiki.addTiddler(new $tw.Tiddler({ ...original.fields, title, text: updated }));
    });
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
    });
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
      }));
  }

  async search(wikiId: string, query: string): Promise<TiddlerFields[]> {
    // Keep untrusted keywords out of the filter grammar.
    return this.withWiki(wikiId, ({ wiki }) =>
      Array.from(wiki.search(query, { field: ['title', 'text', 'tags'] })).flatMap(title => {
        if (title.startsWith('$:/')) return [];
        const tiddler = wiki.getTiddler(title);
        return tiddler ? [tiddlerToFields(tiddler, title)] : [];
      }));
  }

  async listAgentDefinitionsFromWiki(wikiId: string): Promise<AgentDefinition[]> {
    if (!this.getWiki(wikiId)) return [];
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
