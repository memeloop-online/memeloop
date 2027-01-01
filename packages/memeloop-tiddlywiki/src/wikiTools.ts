import { Ajv } from 'ajv';
import type { ToolInvocationContext } from 'memeloop';

type Workspace = { workspaceId?: string };
type Title = Workspace & { title: string };
type Search = { mode?: 'keyword'; query: string } | { mode: 'filter'; filter: string } | { mode: 'vector'; query: string; threshold?: number };
type List = {
  tag?: string;
  type?: string;
  prefix?: string;
  filter?: string;
  limit?: number;
  offset?: number;
  fields?: string[];
};

/** Portable inputs. Workspace selection, authorization and storage belong to the host. */
export interface WikiToolInputs {
  'tiddler-search': Workspace & Search & { limit?: number };
  'tiddler-read': Title;
  'tiddler-list': Workspace & List;
  'tiddler-put': Title & { text: string; tags?: string[]; fields?: Record<string, string> };
  'tiddler-patch': Title & { oldString: string; newString: string };
  'tiddler-delete': Title;
  'tiddler-backlinks': Title & { limit?: number };
  'tiddler-recent': Workspace & { limit?: number; daysAgo?: number };
  'tiddler-tree': Workspace & { root: string; depth?: number };
  'wiki-list-plugins': Workspace;
  'wiki-list': Record<string, never>;
  'wiki-create': { folder: string };
  'wiki-reindex': Workspace & { forceUpdate?: boolean };
  'tiddler-errors': Workspace & { title?: string };
}

export type WikiToolName = keyof WikiToolInputs;
export type WikiSearchMode = NonNullable<Search['mode']>;
export type WikiListOption = keyof List;
export type WikiToolHandlers = {
  [Name in WikiToolName]?: (input: WikiToolInputs[Name], invocation?: ToolInvocationContext) => unknown;
};
export interface WikiToolSchemaOptions {
  /** Defaults to selectable. In single mode the host binds the workspace. */
  workspaceSelection?: 'single' | 'selectable';
  /** Defaults to keyword only. Do not enable arbitrary filters on an untrusted Wiki. */
  searchModes?: readonly WikiSearchMode[];
  /** Defaults to all list options. Pass only the subset supported by this host. */
  listOptions?: readonly WikiListOption[];
}
export interface WikiToolOptions extends WikiToolSchemaOptions {
  handlers: WikiToolHandlers;
  /** Only for selectable, workspace-scoped calls without an explicit workspaceId. */
  resolveWiki?: (conversationId: string) => Promise<string | undefined>;
}
export interface WikiTool {
  name: WikiToolName;
  description: string;
  parameters: Record<string, unknown>;
  parse: (input: unknown) => Record<string, unknown>;
  execute: (input: Record<string, unknown>, invocation?: ToolInvocationContext) => Promise<unknown>;
}

const descriptions: Record<WikiToolName, string> = {
  'tiddler-search': 'Search for tiddlers. Use tiddler-read to retrieve a matching note.',
  'tiddler-read': 'Read a tiddler by its exact title.',
  'tiddler-list': 'List tiddlers matching the supplied constraints.',
  'tiddler-put': 'Create or replace a complete tiddler. Supply the full text; use tiddler-patch for a small edit.',
  'tiddler-patch': 'Replace one unique, literal occurrence of oldString in the tiddler text, preserving other fields.',
  'tiddler-delete': 'Delete a tiddler by its exact title.',
  'tiddler-backlinks': 'Find tiddlers linking to the given title.',
  'tiddler-recent': 'List recently modified tiddlers, newest first.',
  'tiddler-tree': 'Expand the Wiki tree starting at root.',
  'wiki-list-plugins': 'List installed Wiki plugins.',
  'wiki-list': 'List Wiki knowledge bases available to this session and their workspace IDs.',
  'wiki-create': 'Initialize or open a Wiki in the specified folder. Use the returned workspaceId for tiddler operations.',
  'wiki-reindex': 'Refresh the Wiki search index.',
  'tiddler-errors': 'Check a tiddler or recent tiddlers for rendering errors.',
};

const string = { type: 'string' };
const nonempty = { ...string, minLength: 1 };
const title = { ...nonempty, pattern: '\\S', description: 'Exact tiddler title.' };
const positive = { type: 'integer', minimum: 1 };
const workspaceId = { ...nonempty, pattern: '\\S', description: 'Omit to use the conversation Wiki or the host default.' };
const listProperties = {
  tag: nonempty,
  type: nonempty,
  prefix: string,
  filter: nonempty,
  limit: positive,
  offset: { type: 'integer', minimum: 0 },
  fields: { type: 'array', items: nonempty, minItems: 1, uniqueItems: true },
} satisfies Record<WikiListOption, unknown>;

function workspaceObject(selection: WikiToolSchemaOptions['workspaceSelection']) {
  return function object(properties: Record<string, unknown>, required: string[] = []) {
    const fields = selection === 'single' ? properties : { workspaceId, ...properties };
    return { type: 'object', properties: fields, required, additionalProperties: false };
  };
}

function searchSchema(object: ReturnType<typeof workspaceObject>, modes: readonly WikiSearchMode[]) {
  const enabled = [...new Set(modes)];
  if (!enabled.length) throw new TypeError('At least one Wiki search mode is required');
  const keyword = enabled.includes('keyword');
  const properties = {
    mode: { type: 'string', enum: enabled, ...(keyword && { default: 'keyword' }) },
    ...(enabled.some(mode => mode !== 'filter') && { query: nonempty }),
    ...(enabled.includes('filter') && { filter: nonempty }),
    ...(enabled.includes('vector') && { threshold: { type: 'number', minimum: 0, maximum: 1, default: 0.7 } }),
    limit: { ...positive, default: 10 },
  };
  if (enabled.length === 1) return object(properties, keyword ? ['query'] : ['mode', enabled[0] === 'filter' ? 'filter' : 'query']);
  return {
    ...object(properties),
    oneOf: enabled.map(mode =>
      object({
        mode: { const: mode },
        limit: properties.limit,
        ...(mode === 'filter' ? { filter: nonempty } : { query: nonempty }),
        ...(mode === 'vector' && { threshold: properties.threshold }),
      }, mode === 'keyword' ? ['query'] : ['mode', mode === 'filter' ? 'filter' : 'query'])
    ),
  };
}

/** Schema catalog only. Use createWikiTools to expose just the host's implemented capabilities. */
export function createWikiToolSchemas(options: WikiToolSchemaOptions = {}): Record<WikiToolName, Record<string, unknown>> {
  const object = workspaceObject(options.workspaceSelection);
  const list = options.listOptions
    ? Object.fromEntries(options.listOptions.map(key => [key, listProperties[key]]))
    : listProperties;
  const schemas = {
    'tiddler-search': searchSchema(object, options.searchModes ?? ['keyword']),
    'tiddler-read': object({ title }, ['title']),
    'tiddler-list': object(list),
    'tiddler-put': object({
      title,
      text: string,
      tags: { type: 'array', items: nonempty },
      fields: {
        type: 'object',
        description: 'Additional string fields, e.g. type. Use the dedicated title, text and tags parameters.',
        propertyNames: { ...nonempty, not: { enum: ['title', 'text', 'tags', '__proto__', 'prototype', 'constructor'] } },
        additionalProperties: string,
      },
    }, ['title', 'text']),
    'tiddler-patch': object({ title, oldString: nonempty, newString: string }, ['title', 'oldString', 'newString']),
    'tiddler-delete': object({ title }, ['title']),
    'tiddler-backlinks': object({ title, limit: positive }, ['title']),
    'tiddler-recent': object({ limit: positive, daysAgo: positive }),
    'tiddler-tree': object({ root: nonempty, depth: positive }, ['root']),
    'wiki-list-plugins': object({}),
    'wiki-list': { type: 'object', properties: {}, additionalProperties: false },
    'wiki-create': workspaceObject('single')({
      folder: { ...nonempty, pattern: '\\S', description: 'Absolute Wiki directory or a path relative to the current working directory on the selected device.' },
    }, ['folder']),
    'wiki-reindex': object({ forceUpdate: { type: 'boolean' } }),
    'tiddler-errors': object({ title }),
  };
  return structuredClone(schemas);
}

export function createWikiTools(options: WikiToolOptions): WikiTool[] {
  const schemas = createWikiToolSchemas(options);
  const validator = new Ajv({ ownProperties: true, strict: true });
  const tools: WikiTool[] = [];
  function add<Name extends WikiToolName>(name: Name, handler: WikiToolHandlers[Name]) {
    if (!handler) return;
    const parameters = schemas[name];
    const validate = validator.compile<WikiToolInputs[Name]>(parameters);
    const parse = (input: unknown) => {
      if (!validate(input)) throw new TypeError(`Invalid ${name} arguments: ${validator.errorsText(validate.errors)}`);
      return input;
    };
    tools.push({
      name,
      description: descriptions[name],
      parameters,
      parse,
      async execute(input, invocation) {
        invocation?.signal?.throwIfAborted();
        const arguments_ = parse(input);
        if (
          options.resolveWiki && invocation && options.workspaceSelection !== 'single' &&
          name !== 'wiki-list' && name !== 'wiki-create' && !Object.hasOwn(arguments_, 'workspaceId')
        ) {
          const selected = await options.resolveWiki(invocation.conversationId);
          invocation.signal?.throwIfAborted();
          if (selected !== undefined) return handler(parse({ ...arguments_, workspaceId: selected }), invocation);
        }
        return handler(arguments_, invocation);
      },
    });
  }
  for (const name of Object.keys(schemas) as WikiToolName[]) {
    if (Object.hasOwn(options.handlers, name)) add(name, options.handlers[name]);
  }
  return tools;
}
