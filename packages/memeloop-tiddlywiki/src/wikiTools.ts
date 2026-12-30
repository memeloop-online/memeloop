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
  'wiki-search': Workspace & Search & { limit?: number };
  'wiki-read': Title;
  'wiki-list': Workspace & List;
  'wiki-put': Title & { text: string; tags?: string[]; fields?: Record<string, string> };
  'wiki-patch': Title & { oldString: string; newString: string };
  'wiki-delete': Title;
  'wiki-backlinks': Title & { limit?: number };
  'wiki-recent': Workspace & { limit?: number; daysAgo?: number };
  'wiki-tree': Workspace & { root: string; depth?: number };
  'wiki-list-plugins': Workspace;
  'wiki-list-workspaces': Record<string, never>;
  'wiki-reindex': Workspace & { forceUpdate?: boolean };
  'wiki-errors': Workspace & { title?: string };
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
}
export interface WikiTool {
  name: WikiToolName;
  description: string;
  parameters: Record<string, unknown>;
  parse: (input: unknown) => Record<string, unknown>;
  execute: (input: Record<string, unknown>, invocation?: ToolInvocationContext) => Promise<unknown>;
}

const descriptions: Record<WikiToolName, string> = {
  'wiki-search': 'Search for tiddlers. Use wiki-read to retrieve a matching note.',
  'wiki-read': 'Read a tiddler by its exact title.',
  'wiki-list': 'List tiddlers matching the supplied constraints.',
  'wiki-put': 'Create or replace a complete tiddler. Supply the full text; use wiki-patch for a small edit.',
  'wiki-patch': 'Replace one unique, literal occurrence of oldString in the tiddler text, preserving other fields.',
  'wiki-delete': 'Delete a tiddler by its exact title.',
  'wiki-backlinks': 'Find tiddlers linking to the given title.',
  'wiki-recent': 'List recently modified tiddlers, newest first.',
  'wiki-tree': 'Expand the Wiki tree starting at root.',
  'wiki-list-plugins': 'List installed Wiki plugins.',
  'wiki-list-workspaces': 'List workspaces available to this session.',
  'wiki-reindex': 'Refresh the Wiki search index.',
  'wiki-errors': 'Check a tiddler or recent tiddlers for rendering errors.',
};

const string = { type: 'string' };
const nonempty = { ...string, minLength: 1 };
const title = { ...nonempty, pattern: '\\S', description: 'Exact tiddler title.' };
const positive = { type: 'integer', minimum: 1 };
const workspaceId = { ...nonempty, description: 'Omit to use the host-selected workspace.' };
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
    'wiki-search': searchSchema(object, options.searchModes ?? ['keyword']),
    'wiki-read': object({ title }, ['title']),
    'wiki-list': object(list),
    'wiki-put': object({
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
    'wiki-patch': object({ title, oldString: nonempty, newString: string }, ['title', 'oldString', 'newString']),
    'wiki-delete': object({ title }, ['title']),
    'wiki-backlinks': object({ title, limit: positive }, ['title']),
    'wiki-recent': object({ limit: positive, daysAgo: positive }),
    'wiki-tree': object({ root: nonempty, depth: positive }, ['root']),
    'wiki-list-plugins': object({}),
    'wiki-list-workspaces': { type: 'object', properties: {}, additionalProperties: false },
    'wiki-reindex': object({ forceUpdate: { type: 'boolean' } }),
    'wiki-errors': object({ title }),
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
        return handler(parse(input), invocation);
      },
    });
  }
  for (const name of Object.keys(schemas) as WikiToolName[]) {
    if (Object.hasOwn(options.handlers, name)) add(name, options.handlers[name]);
  }
  return tools;
}
