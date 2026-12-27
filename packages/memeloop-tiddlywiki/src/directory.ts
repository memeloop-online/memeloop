import { createWikiModules, type WikiModuleTool } from './modules.js';
import { isWikiOperation, type WikiOperation } from './operations.js';
import { revisionOf } from './revision.js';
import { asWikiInstance, type WikiInstance, wikiLanguage, type WikiTiddler } from './types.js';

export const wikiPromptTags = {
  Describe: '$:/tags/AI/Prompt/Describe',
  DataSource: '$:/tags/AI/Prompt/DataSource',
  Actions: '$:/tags/AI/Prompt/Actions',
  Tool: '$:/tags/AI/Tool',
} as const;

type Role = keyof typeof wikiPromptTags;
export interface WikiEntry {
  title: string;
  source: string;
  origin: 'shadow' | 'override' | 'local';
  role: Role;
  language: string;
  caption: string;
  description: string;
  name?: string;
  introduction?: string;
}

export interface WikiDirectoryOptions {
  instance: unknown;
  workspaceId: string;
  /** Only use trusted with a Wiki whose installed code you trust. */
  access?: 'read' | 'trusted';
  /** Optional, synchronous narrowing of the host's existing access policy. */
  visible?: (title: string, role: Role, toolName?: string) => boolean;
}

interface Item {
  entry: WikiEntry;
  tiddler: WikiTiddler;
  tool?: WikiModuleTool;
}

function readable(wiki: WikiInstance['wiki'], tiddler: WikiTiddler, trusted: boolean): string {
  const { title, type, text } = tiddler.fields;
  if (type === 'text/plain') return text ?? '';
  if (type && type !== 'text/vnd.tiddlywiki') return '';
  if (!trusted) return text ?? '';
  return wiki.renderTiddler('text/plain', title);
}

function describeEntry(wiki: WikiInstance['wiki'], tiddler: WikiTiddler, role: Role): WikiEntry {
  const { title } = tiddler.fields;
  const source = wiki.getShadowSource(title);
  return {
    title,
    role,
    source: source ?? 'local',
    origin: source ? (wiki.tiddlerExists(title) ? 'override' : 'shadow') : 'local',
    language: wikiLanguage(tiddler.getFieldString('language', '')),
    caption: tiddler.getFieldString('caption', ''),
    description: tiddler.getFieldString('description', ''),
  };
}

function entriesFor(options: WikiDirectoryOptions, instance: WikiInstance, tools: readonly WikiModuleTool[]): Item[] {
  const { wiki } = instance;
  const byTitle = new Map(tools.map(tool => [tool.title, tool]));
  const items = new Map<string, Item>();
  for (const role of Object.keys(wikiPromptTags) as Role[]) {
    const titles = role === 'Tool' ? byTitle.keys() : wiki.getTiddlersWithTag(wikiPromptTags[role]);
    for (const title of titles) {
      const tiddler = wiki.getTiddler(title);
      if (!tiddler || tiddler.isDraft() || items.has(title)) continue;
      const tool = byTitle.get(title);
      if (role === 'Tool') {
        if (!tool || isWikiOperation(tool.name)) continue;
      } else if (tiddler.fields.type && !['text/plain', 'text/vnd.tiddlywiki'].includes(tiddler.fields.type)) continue;
      if (options.visible && !options.visible(title, role, tool?.name)) continue;
      const entry = describeEntry(wiki, tiddler, role);
      if (role === 'Describe') entry.introduction = readable(wiki, tiddler, options.access === 'trusted');
      if (tool) entry.name = tool.name;
      items.set(title, { entry, tiddler, tool });
    }
  }
  return Array.from(items.values()).sort((a, b) => a.entry.title < b.entry.title ? -1 : 1);
}

type Input = Record<string, unknown>;
function stringArgument(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Expected a non-empty string');
  return value;
}

function page<T>(rows: T[], { limit = 25, offset = 0 }: Input) {
  if (
    typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
    typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
  ) {
    throw new TypeError('Invalid Wiki page');
  }
  const next = offset + limit;
  return { items: rows.slice(offset, next), total: rows.length, ...(next < rows.length && { nextOffset: next }) };
}

function variableMap(value: unknown): Record<string, string> {
  const variables: Record<string, string> = Object.create(null) as Record<string, string>;
  if (value === undefined) return variables;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid Wiki variables');
  for (const [key, argument] of Object.entries(value)) {
    if (!key || ['__proto__', 'constructor', 'prototype'].includes(key) || typeof argument !== 'string') {
      throw new TypeError('Expected named string variables');
    }
    variables[key] = argument;
  }
  return variables;
}

export interface WikiDirectorySnapshot {
  summary: string;
  revision: string;
  operations: WikiOperation[];
}

/** Resolve against TW itself. No secondary index, filesystem scanner, or plugin lifecycle. */
export function createWikiDirectory(options: WikiDirectoryOptions, modules = createWikiModules(options.instance, options.workspaceId)) {
  options = { ...options };
  const instance = asWikiInstance(options.instance);
  const { wiki } = instance;
  const trusted = options.access === 'trusted';

  function collect() {
    const items = entriesFor(options, instance, modules.listTools());
    const introductions = items.filter(({ entry }) => entry.role === 'Describe');
    const summary = introductions.map(({ entry }) => `${entry.source} (${entry.language}) ${entry.title}: ${entry.introduction ?? ''}`).join('\n');
    const operations: WikiOperation[] = [];
    if (items.length) operations.push('wiki_plugin_guide');
    if (trusted && items.some(({ entry }) => entry.role === 'DataSource')) operations.push('wiki_run_query');
    if (trusted && items.some(({ entry }) => entry.role === 'Actions')) operations.push('wiki_run_action');
    const revision = revisionOf([
      options.workspaceId,
      trusted,
      items.map(({ entry, tool, tiddler }) => [entry, tool?.revision, tiddler.fields.type, tiddler.fields.filter, tool ? undefined : tiddler.fields.text]),
    ]);
    return { items, snapshot: { summary, revision, operations } };
  }

  function inspect(items: Item[], input: Input) {
    const scope = input.source === undefined ? items : items.filter(({ entry }) => entry.source === input.source);
    if (input.operation === 'browse') {
      if (input.source !== undefined) return page(scope.map(item => item.entry), input);
      const groups = new Map<string, { source: string; introductions: WikiEntry[]; count: number }>();
      for (const { entry } of scope) {
        const group = groups.get(entry.source) ?? { source: entry.source, introductions: [], count: 0 };
        if (entry.role === 'Describe') group.introductions.push(entry);
        group.count++;
        groups.set(entry.source, group);
      }
      return page([...groups.values()], input);
    }
    if (input.operation === 'read') {
      const title = stringArgument(input.title);
      const item = scope.find(candidate => candidate.entry.title === title);
      if (!item) throw new Error('Wiki entry unavailable');
      const { entry, tiddler, tool } = item;
      if (tool) return { ...entry, parameters: structuredClone(tool.parameters) };
      return {
        ...entry,
        text: entry.introduction ?? readable(wiki, tiddler, trusted),
        ...(entry.role === 'DataSource' && { filter: tiddler.getFieldString('filter', '') }),
      };
    }
    if (input.operation !== 'search') throw new TypeError('Unknown Wiki directory operation');
    const needle = stringArgument(input.query).toLowerCase();
    const matches: WikiEntry[] = [];
    const missedByLanguage: Record<string, number> = Object.create(null) as Record<string, number>;
    const matchedSources = new Set(scope.filter(({ entry }) => entry.origin !== 'local' && entry.introduction?.toLowerCase().includes(needle)).map(({ entry }) => entry.source));
    for (const { entry, tiddler, tool } of scope) {
      const hit = [entry.title, entry.caption, entry.description, entry.name, entry.introduction].some(value => value?.toLowerCase().includes(needle));
      if (
        hit || matchedSources.has(entry.source) ||
        (input.fullText === true && !tool && readable(wiki, tiddler, trusted).toLowerCase().includes(needle))
      ) {
        matches.push(entry);
      } else {
        missedByLanguage[entry.language] = (missedByLanguage[entry.language] ?? 0) + 1;
      }
    }
    return { ...page(matches, input), missed: scope.length - matches.length, missedByLanguage };
  }

  function execute(operation: WikiOperation, input: Input, revision: string) {
    const { items, snapshot } = collect();
    if (revision !== snapshot.revision || !snapshot.operations.includes(operation)) throw new Error('Wiki directory unavailable or changed');
    if (operation === 'wiki_plugin_guide') return inspect(items, input);
    const title = stringArgument(input.title);
    const item = items.find(candidate => candidate.entry.title === title);
    if (!item || !trusted) throw new Error('Wiki entry unavailable');
    const { entry, tiddler } = item;
    if (operation === 'wiki_run_query' && entry.role === 'DataSource') {
      const filter = stringArgument(tiddler.fields.filter);
      // Node TW filters allocate arrays in their own realm. Return host arrays
      // to keep Core's strict portable-result checks intact.
      return page(Array.from(wiki.filterTiddlers(filter, instance.rootWidget)), input);
    }
    if (operation !== 'wiki_run_action' || entry.role !== 'Actions') throw new Error('Wiki entry has the wrong role');
    wiki.invokeActionString(stringArgument(tiddler.fields.text), null, variableMap(input.variables), { parentWidget: instance.rootWidget });
    // TW dispatch has no return value. The action may have decided to make no changes.
    return { title, invoked: true };
  }

  return { snapshot: (): WikiDirectorySnapshot => collect().snapshot, execute };
}
