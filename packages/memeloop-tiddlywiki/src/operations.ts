import type { ConversationTool } from 'memeloop';

const title = { type: 'string', minLength: 1, description: 'Exact tiddler title from the Wiki directory.' };
const pagination = {
  offset: { type: 'integer', minimum: 0 },
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
};

/** These are host tools, not JS functions to install in the wiki. */
export const wikiOperations = {
  wiki_plugin_guide: {
    description: 'Browse, search or read Wiki plugin instructions, data sources, actions and JS tools. Start with {operation:"browse"}. No actions are invoked.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['browse', 'search', 'read'] },
        source: { type: 'string', description: 'Branch identifier from browse. Omit for the root or a global search.' },
        title,
        query: { type: 'string', minLength: 1, description: 'Literal search; required for search.' },
        fullText: { type: 'boolean', description: 'Also search readable documentation, not module code.' },
        ...pagination,
      },
      required: ['operation'],
      additionalProperties: false,
      description:
        'Browse a branch via source. Search by query. Read one entry by title. Call a Tool by name, a DataSource via wiki_run_query or an Actions entry via wiki_run_action, when available.',
    },
  },
  wiki_run_query: {
    description: 'Run a published Wiki DataSource filter by exact title. Returns a page of matching tiddler titles. Read individual notes with the host’s ordinary Wiki reader.',
    parameters: { type: 'object', properties: { title, ...pagination }, required: ['title'], additionalProperties: false },
  },
  wiki_run_action: {
    description: 'Invoke a published Wiki Actions entry by exact title. Pass named string variables per its description. Can change the wiki; verify the outcome separately.',
    parameters: {
      type: 'object',
      properties: { title, variables: { type: 'object', additionalProperties: { type: 'string' } } },
      required: ['title'],
      additionalProperties: false,
    },
  },
} satisfies Record<string, Pick<ConversationTool, 'parameters' | 'description'>>;

export type WikiOperation = keyof typeof wikiOperations;

export function isWikiOperation(name: string): name is WikiOperation {
  return Object.hasOwn(wikiOperations, name);
}
