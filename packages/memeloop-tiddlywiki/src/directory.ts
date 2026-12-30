import { createWikiModules, type WikiModuleTool } from './modules.js';
import { assertWikiOperationInput, isWikiOperation, type WikiOperation } from './operations.js';
import { parsePromptInput, promptTool, type WikiPromptTool, wikiPromptToolName } from './promptTools.js';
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
  root: string;
  origin: 'shadow' | 'override' | 'local';
  role: Role | 'Documentation';
  /** Original tag of a documentation-only entry with no usable implementation. */
  declaredRole?: 'DataSource' | 'Actions';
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
  prompt?: WikiPromptTool;
}

function introductionSummary(items: Item[]): string {
  const entries = items.map(item => item.entry).filter(entry => entry.role === 'Describe');
  const singleLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/gu, ' ');
  const labels = new Map<string, string>();
  const taken = new Set<string>();
  const suffixes = new Map<string, string[]>();
  const counts = new Map<string, number>();
  for (const { origin, title, root } of entries) {
    if (origin === 'local') {
      taken.add(singleLine(title));
    } else if (!suffixes.has(root)) {
      const parts = singleLine(root).split('/');
      const candidates = parts.map((_, index) => parts.slice(index).join('/')).reverse();
      suffixes.set(root, candidates);
      for (const name of candidates) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  for (const [root, candidates] of suffixes) {
    let label = candidates.find(name => name.trim() && counts.get(name) === 1 && !taken.has(name)) ?? singleLine(root);
    while (taken.has(label)) label = 'plugin:' + label;
    labels.set(root, label);
    taken.add(label);
  }

  const groups = new Map<string, string[]>();
  for (const entry of entries) {
    const label = entry.origin === 'local' ? singleLine(entry.title) : labels.get(entry.root)!;
    const lines = groups.get(entry.language) ?? [];
    lines.push('- ' + label + ': ' + singleLine(entry.introduction ?? ''));
    groups.set(entry.language, lines);
  }
  return [...groups.keys()].sort().map(language => 'Wiki plugins (' + language + '):\n' + groups.get(language)!.sort().join('\n')).join('\n');
}

function readable(wiki: WikiInstance['wiki'], tiddler: WikiTiddler, trusted: boolean): string {
  const { title, type, text } = tiddler.fields;
  if (typeof text !== 'string') return '';
  if (type === 'text/plain') return text;
  if (type && type !== 'text/vnd.tiddlywiki') return '';
  if (!trusted) return text;
  return wiki.renderTiddler('text/plain', title);
}

// Escape the prefix itself so even a literal "plugin:local" has a distinct,
// stable ID. Never allocate IDs based on which other groups happen to be visible.
function pluginRoot(title: string): string {
  return title === 'local' || title.startsWith('plugin:') || !title.trim() ? `plugin:${title}` : title;
}

type DirectoryWiki = WikiInstance['wiki'] & { parseFilter?(filter: string): unknown };

function hasImplementation(wiki: DirectoryWiki, tiddler: WikiTiddler, role: 'DataSource' | 'Actions'): boolean {
  const body = role === 'DataSource' ? tiddler.fields.filter : tiddler.fields.text;
  if (typeof body !== 'string' || !body.trim()) return false;
  // TW's compiler converts syntax errors into result titles. Parse without
  // compiling or executing the filter; lightweight hosts may omit this API.
  if (role === 'DataSource') {
    try {
      wiki.parseFilter?.(body);
    } catch {
      return false;
    }
  }
  return true;
}

function describeEntry(wiki: WikiInstance['wiki'], tiddler: WikiTiddler, role: Role): WikiEntry {
  const { title } = tiddler.fields;
  const source = wiki.getShadowSource(title) ?? undefined;
  const documentation = (role === 'DataSource' || role === 'Actions') && !hasImplementation(wiki, tiddler, role);
  return {
    title,
    ...(documentation ? { role: 'Documentation', declaredRole: role } : { role }),
    root: source === undefined ? 'local' : pluginRoot(source),
    origin: source === undefined ? 'local' : wiki.tiddlerExists(title) ? 'override' : 'shadow',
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
      const name = role === 'Actions' || role === 'DataSource' ? wikiPromptToolName(role, title) : tool?.name;
      if (options.visible && !options.visible(title, role, name)) continue;
      const entry = describeEntry(wiki, tiddler, role);
      if (role === 'Describe') entry.introduction = readable(wiki, tiddler, options.access === 'trusted');
      if (tool) entry.name = tool.name;
      let prompt: WikiPromptTool | undefined;
      if (options.access === 'trusted' && (entry.role === 'Actions' || entry.role === 'DataSource')) {
        prompt = promptTool(wiki, tiddler, entry.role);
        if (prompt) entry.name = prompt.name;
        else {
          entry.declaredRole = entry.role;
          entry.role = 'Documentation';
        }
      }
      items.set(title, { entry, tiddler, tool, prompt });
    }
  }
  return Array.from(items.values()).sort((a, b) => a.entry.title < b.entry.title ? -1 : 1);
}

type Input = Record<string, unknown>;
function stringArgument(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Expected a non-empty string');
  return value;
}

function page<T>(rows: T[], { limit = 25, offset = 0 }: { limit?: number; offset?: number }) {
  const next = offset + limit;
  return { items: rows.slice(offset, next), total: rows.length, ...(next < rows.length && { nextOffset: next }) };
}

function searchContexts(items: Item[], trusted: boolean) {
  const guides = new Map<string, WikiEntry[]>();
  const callableRoots = new Set<string>();
  const byTitle = new Map<string, string>();
  for (const { entry } of items) {
    if (entry.role !== 'Describe' || !entry.introduction?.trim()) continue;
    const group = guides.get(entry.root) ?? [];
    group.push(entry);
    guides.set(entry.root, group);
  }
  for (const { entry, prompt, tool } of items) {
    if (!trusted || (!prompt && !tool)) continue;
    callableRoots.add(entry.root);
    const context = guides.get(entry.root)?.filter(({ language }) =>
      language === 'und' || entry.language === 'und' || language === entry.language,
    ).map(guide => guide.introduction).join('\n');
    if (context) byTitle.set(entry.title, context);
  }
  const catalog = Array.from(guides).flatMap(([root, entries]) =>
    callableRoots.has(root) ? [] : entries.map(entry => entry.introduction),
  ).join('\n');
  return { byTitle, catalog };
}

export interface WikiDirectorySnapshot {
  contexts: ReturnType<typeof searchContexts>;
  summary: string;
  revision: string;
  operations: WikiOperation[];
  promptTools: WikiPromptTool[];
}

/** Resolve against TW itself. No secondary index, filesystem scanner, or plugin lifecycle. */
export function createWikiDirectory(options: WikiDirectoryOptions, modules = createWikiModules(options.instance, options.workspaceId)) {
  options = { ...options };
  const instance = asWikiInstance(options.instance);
  const { wiki } = instance;
  const trusted = options.access === 'trusted';

  function collect() {
    const items = entriesFor(options, instance, modules.listTools());
    const summary = introductionSummary(items);
    const operations: WikiOperation[] = [];
    if (items.length) operations.push('wiki-catalog');
    if (trusted && items.some(({ entry }) => entry.role === 'DataSource')) operations.push('wiki-run-query');
    if (trusted && items.some(({ entry }) => entry.role === 'Actions')) operations.push('wiki-run-action');
    const revision = revisionOf([
      options.workspaceId,
      trusted,
      items.map(({ entry, tool, tiddler: { fields } }) => [
        entry, tool?.revision, fields.type, fields.filter, fields.parameters, tool ? undefined : fields.text,
      ]),
    ]);
    const promptTools = items.flatMap(({ prompt }) => prompt ? [prompt] : []);
    return { items, snapshot: { summary, revision, operations, promptTools, contexts: searchContexts(items, trusted) } };
  }

  function inspect(items: Item[], input: Input) {
    const scope = input.root === undefined ? items : items.filter(({ entry }) => entry.root === input.root);
    if (input.operation === undefined || input.operation === 'browse') {
      if (input.root !== undefined) return page(scope.map(item => item.entry), input);
      const groups = new Map<string, { root: string; type: 'local' | 'plugin'; introductions: WikiEntry[]; count: number }>();
      for (const { entry } of scope) {
        const group = groups.get(entry.root) ?? { root: entry.root, type: entry.origin === 'local' ? 'local' : 'plugin', introductions: [], count: 0 };
        if (entry.role === 'Describe') group.introductions.push(entry);
        group.count++;
        groups.set(entry.root, group);
      }
      return page(Array.from(groups.values(), group => ({ ...group, next: { operation: 'browse', root: group.root } })), input);
    }
    if (input.operation === 'read') {
      const title = stringArgument(input.title);
      const item = scope.find(candidate => candidate.entry.title === title);
      if (!item) throw new Error('Wiki entry unavailable');
      const { entry, tiddler, tool } = item;
      if (tool) return { ...entry, parameters: structuredClone(tool.parameters) };
      return {
        ...entry,
        ...(item.prompt && { parameters: item.prompt.parameters }),
        text: entry.introduction ?? readable(wiki, tiddler, trusted),
        ...(entry.role === 'DataSource' && { filter: tiddler.getFieldString('filter', '') }),
      };
    }
    if (input.operation !== 'search') throw new TypeError('Unknown Wiki directory operation');
    const needle = stringArgument(input.query).toLowerCase();
    const matches: WikiEntry[] = [];
    const missedByLanguage: Record<string, number> = Object.create(null) as Record<string, number>;
    const matchedRoots = new Set(scope.filter(({ entry }) => entry.origin !== 'local' && entry.introduction?.toLowerCase().includes(needle)).map(({ entry }) => entry.root));
    for (const { entry, tiddler, tool } of scope) {
      const hit = [entry.title, entry.caption, entry.description, entry.name, entry.introduction].some(value => value?.toLowerCase().includes(needle));
      if (
        hit || matchedRoots.has(entry.root) ||
        (input.fullText === true && !tool && readable(wiki, tiddler, trusted).toLowerCase().includes(needle))
      ) {
        matches.push(entry);
      } else {
        missedByLanguage[entry.language] = (missedByLanguage[entry.language] ?? 0) + 1;
      }
    }
    return { ...page(matches, input), missed: scope.length - matches.length, missedByLanguage };
  }

  function execute(operation: WikiOperation, input: Input, revision: string, promptName?: string) {
    if (promptName === undefined) assertWikiOperationInput(operation, input);
    const { items, snapshot } = collect();
    if (revision !== snapshot.revision || !snapshot.operations.includes(operation)) throw new Error('Wiki directory unavailable or changed');
    if (operation === 'wiki-catalog' && promptName === undefined) return inspect(items, input);
    const direct = promptName !== undefined;
    const item = direct
      ? items.find(candidate => candidate.prompt?.name === promptName)
      : items.find(candidate => candidate.entry.title === input.title);
    if (!item || !trusted) throw new Error('Wiki entry unavailable');
    const { prompt, tiddler, entry: { title } } = item;
    if (prompt?.operation !== operation) throw new Error('Wiki entry has the wrong role');
    const arguments_ = direct ? input : (input.variables ?? {}) as Input;
    if (!direct && !prompt.declared && operation === 'wiki-run-query' && Object.hasOwn(input, 'variables')) {
      throw new TypeError('Invalid wiki-run-query arguments: query has no declared variables');
    }
    const parsed = direct || prompt.declared
      ? parsePromptInput(prompt, arguments_, tiddler, direct)
      : { variables: arguments_, paging: input };
    const variables = Object.create(null) as Record<string, string>;
    if (prompt.declared) {
      for (const [key, value] of Object.entries(parsed.variables)) variables[key] = typeof value === 'string' ? value : JSON.stringify(value);
    } else {
      Object.assign(variables, input.variables);
    }
    if (operation === 'wiki-run-query') {
      const filter = stringArgument(tiddler.fields.filter);
      const widget = prompt.declared ? instance.rootWidget.makeFakeWidgetWithVariables(variables) : instance.rootWidget;
      // Node TW filters allocate arrays in their own realm. Return host arrays
      // to keep Core's strict portable-result checks intact.
      return page(Array.from(wiki.filterTiddlers(filter, widget)), direct ? parsed.paging : input);
    }
    const parentWidget = wiki.makeWidget(null, { parentWidget: instance.rootWidget });
    let received = false;
    let receipt: { outcome: 'success' | 'failure'; message?: string; createdTitle?: string } | undefined;
    const onResult = ({ paramObject }: { paramObject?: unknown }): boolean => {
      // Discard the whole report on duplicates, even if one looked valid.
      receipt = undefined;
      if (received) return false;
      received = true;
      if (!paramObject || typeof paramObject !== 'object' || Array.isArray(paramObject)) return false;
      if (Object.keys(paramObject).some(key => !['status', 'message', 'createdTitle'].includes(key))) return false;
      const { status, message, createdTitle } = paramObject as Record<string, unknown>;
      if (status !== 'success' && status !== 'failure') return false;
      if (message !== undefined && (typeof message !== 'string' || message.length > 1024)) return false;
      if (createdTitle !== undefined && (typeof createdTitle !== 'string' || createdTitle.length > 256 || !createdTitle.trim())) return false;
      receipt = { outcome: status };
      if (message !== undefined) receipt.message = message;
      if (createdTitle !== undefined) receipt.createdTitle = createdTitle;
      return false;
    };
    parentWidget.addEventListener('tm-ai-action-result', onResult);
    try {
      wiki.invokeActionString(stringArgument(tiddler.fields.text), null, variables, { parentWidget });
    } finally {
      parentWidget.removeEventListener('tm-ai-action-result', onResult);
    }
    return { title, invoked: true, ...(receipt ?? { outcome: 'unknown' }) };
  }

  return { snapshot: (): WikiDirectorySnapshot => collect().snapshot, execute };
}
