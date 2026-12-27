/**
 * Wiki manager using the tiddlywiki npm package: boot wiki from path, use Wiki API for get/set/list/search.
 * Uses a package-owned structural field type so public declarations do not
 * force consumers to install TiddlyWiki's incomplete ambient type bundle.
 * Wiki folder must exist and contain tiddlywiki.info (e.g. created with `npx tiddlywiki <path> --init`).
 */
import type { WikiContributions, WikiInstance } from '@memeloop/tiddlywiki';
import { type AgentDefinition, type MemeLoopLogger, validateAgentDefinition } from 'memeloop';
import fs from 'node:fs';
import path from 'node:path';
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

export type WikiHost = WikiContributions;
type WikiAccess = NonNullable<NodeConfig['wikiAccess']>;

export interface IWikiManager {
  /** Optional for embedders that provide only storage or supply their own runtime host. */
  getWikiHost?(wikiId: string, access: WikiAccess): Promise<WikiHost | undefined>;
  getTiddler(wikiId: string, title: string): Promise<TiddlerFields | null>;
  setTiddler(wikiId: string, tiddler: TiddlerFields): Promise<void>;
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
};

function isWikiFolder(directory: string): boolean {
  return fs.statSync(path.join(directory, 'tiddlywiki.info'), { throwIfNoEntry: false })?.isFile() === true;
}

function tiddlerToFields(tiddler: { fields: TiddlerFields }, title: string): TiddlerFields {
  const f = { ...tiddler.fields };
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

  private wikiPath(wikiId: string): string {
    const resolved = path.resolve(this.basePath, wikiId);
    const base = path.resolve(this.basePath);
    const relative = path.relative(base, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('wikiId escapes base path');
    }
    return resolved;
  }

  private getWiki(wikiId: string): CachedWiki {
    let entry = this.cache.get(wikiId);
    if (!entry) {
      const wikiPath = this.wikiPath(wikiId);
      const instance = import('@memeloop/tiddlywiki/node').then(({ bootWiki }) => bootWiki({ path: wikiPath }) as Promise<TiddlyWikiInstance>);
      entry = { instance, hosts: {} };
      this.cache.set(wikiId, entry);
    }
    return entry;
  }

  async getWikiHost(wikiId: string, access: WikiAccess = 'read'): Promise<WikiHost | undefined> {
    if (!this.cache.has(wikiId) && !isWikiFolder(this.wikiPath(wikiId))) return undefined;
    const entry = this.getWiki(wikiId);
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
    const $tw = await this.getWiki(wikiId).instance;
    const tiddler = $tw.wiki.getTiddler(title);
    if (!tiddler) return null;
    return tiddlerToFields(tiddler, title);
  }

  async setTiddler(wikiId: string, tiddler: TiddlerFields): Promise<void> {
    const $tw = await this.getWiki(wikiId).instance;
    const fields = { ...tiddler };
    if (!fields.title) fields.title = '';
    $tw.wiki.addTiddler(new $tw.Tiddler(fields));
  }

  async listTiddlers(
    wikiId: string,
    filter?: { tag?: string; type?: string },
  ): Promise<TiddlerFields[]> {
    const $tw = await this.getWiki(wikiId).instance;
    let filterString = '[all[tiddlers]!is[system]sort[title]]';
    if (filter?.tag) {
      filterString = `[all[tiddlers]!is[system]tag[${filter.tag}]sort[title]]`;
    } else if (filter?.type) {
      filterString = `[all[tiddlers]!is[system]type[${filter.type}]sort[title]]`;
    }
    const titles = $tw.wiki.filterTiddlers(filterString);
    const out: TiddlerFields[] = [];
    for (const title of titles) {
      const tiddler = $tw.wiki.getTiddler(title);
      if (tiddler) out.push(tiddlerToFields(tiddler, title));
    }
    return out;
  }

  async search(wikiId: string, query: string): Promise<TiddlerFields[]> {
    const $tw = await this.getWiki(wikiId).instance;
    const escaped = query.replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
    const filterString = `[all[tiddlers]!is[system]search:title,text,tags[${escaped}]]`;
    const titles = $tw.wiki.filterTiddlers(filterString);
    const out: TiddlerFields[] = [];
    for (const title of titles) {
      const tiddler = $tw.wiki.getTiddler(title);
      if (tiddler) out.push(tiddlerToFields(tiddler, title));
    }
    return out;
  }

  async listAgentDefinitionsFromWiki(wikiId: string): Promise<AgentDefinition[]> {
    if (!this.cache.has(wikiId) && !isWikiFolder(this.wikiPath(wikiId))) return [];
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
