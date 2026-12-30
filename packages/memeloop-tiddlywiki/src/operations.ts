import { Ajv, type ValidateFunction } from 'ajv';
import type { ConversationTool } from 'memeloop';

const nonBlank = { type: 'string', minLength: 1, pattern: '\\S' };
const title = { ...nonBlank, description: 'Exact entry ID (tiddler title) from a wiki-catalog result, not its root, caption or JS tool name.' };
const pagination = {
  offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Start at 0 or pass nextOffset from the previous page of the same request.' },
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 25, description: 'Maximum number of items per page.' },
};

/** These are host tools, not JS functions to install in the wiki. */
export const wikiOperations = {
  'wiki-catalog': {
    description:
      'Explore published Wiki instructions, data sources, actions and JS tools without running them. For knowledge-only plugins, use this catalog to search and read entries; they have no standalone tools. Start with {} to list groups, then pass a returned root to browse its entries.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['browse', 'search', 'read'],
          default: 'browse',
          description: 'Browse groups or entries (default), search by query, or read one entry by title.',
        },
        root: { ...nonBlank, description: 'Copy the exact group ID returned by {}. Use local for local entries. Some plugin IDs are escaped. Omit for all groups.' },
        title,
        query: { ...nonBlank, description: 'Literal, case-insensitive text. Required only for search.' },
        fullText: { type: 'boolean', description: 'Search only: also match readable documentation, never JS source code.' },
        ...pagination,
      },
      additionalProperties: false,
      // An absent operation matches browse. Only browse and search return pages.
      if: { properties: { operation: { const: 'browse' } } },
      then: { properties: { query: false, fullText: false, title: false } },
      else: {
        if: { properties: { operation: { const: 'search' } } },
        then: { required: ['query'], properties: { title: false } },
        else: { required: ['title'], properties: { query: false, fullText: false, offset: false, limit: false } },
      },
      description:
        'Use root to scope browse, search or read. Documentation entries are read-only. Call a published tool directly by its discovered name; use tools.describe(name) for its parameters.',
      examples: [
        {},
        { root: 'local' },
        { operation: 'browse', root: '$:/plugins/example/calendar' },
        { operation: 'search', query: 'events' },
        { operation: 'search', root: 'local', query: 'events', fullText: true, limit: 10 },
        { operation: 'read', root: '$:/plugins/example/calendar', title: 'Calendar/Find' },
      ],
    },
  },
  'wiki-run-query': {
    description: 'Run a published Wiki DataSource filter by exact title. Returns a page of matching tiddler titles. Read individual notes with the host’s ordinary Wiki reader.',
    parameters: {
      type: 'object',
      properties: {
        title,
        variables: {
          type: 'object',
          description: 'For parameterized queries only. Pass plugin arguments here, including any declared offset or limit. Top-level offset and limit always control paging.',
          propertyNames: { ...nonBlank, not: { enum: ['__proto__', 'constructor', 'prototype'] } },
        },
        ...pagination,
      },
      required: ['title'],
      additionalProperties: false,
      examples: [{ title: 'Calendar/Find', limit: 10 }],
    },
  },
  'wiki-run-action': {
    description: 'Invoke a published Wiki Actions entry by exact title. Pass named string variables per its description. Can change the wiki. invoked means dispatch only; outcome is self-reported or unknown. Read back to verify.',
    parameters: {
      type: 'object',
      properties: {
        title,
        variables: {
          type: 'object',
          description: 'Named string values specified by the Actions entry.',
          propertyNames: { ...nonBlank, not: { enum: ['__proto__', 'constructor', 'prototype'] } },
          additionalProperties: { type: 'string' },
        },
      },
      required: ['title'],
      additionalProperties: false,
      examples: [{ title: 'Calendar/Add', variables: { caption: 'Breakfast', startDate: '2026-05-07T08:00:00+08:00' } }],
    },
  },
} satisfies Record<string, Pick<ConversationTool, 'parameters' | 'description'>>;

export type WikiOperation = keyof typeof wikiOperations;

export function isWikiOperation(name: string): name is WikiOperation {
  return Object.hasOwn(wikiOperations, name);
}

const validators = new Map<WikiOperation, ValidateFunction>();

/** The same published contract applies before host consent and at worker dispatch. */
export function assertWikiOperationInput(operation: WikiOperation, input: unknown): void {
  if (!isWikiOperation(operation)) throw new TypeError('Unknown Wiki operation');
  let validate = validators.get(operation);
  if (!validate) {
    validate = new Ajv({ strict: true, ownProperties: true }).compile(wikiOperations[operation].parameters);
    validators.set(operation, validate);
  }
  if (!validate(input)) {
    const error = validate.errors?.[0];
    throw new TypeError(`Invalid ${operation} arguments${error?.instancePath ?? ''}: ${error?.message}`);
  }
}
