import type { AgentDefinition } from './types.js';

/** A delegatable definition with searchable role metadata and an explicit permission policy. */
export interface AgentProfile extends AgentDefinition {
  type: AgentProfileType;
  role?: AgentRoleDescriptor;
  permissions: ToolPermissionRules;
}

/** Drop registry-only search fields when handing a role to the execution host. */
export function agentDefinitionForRole({ type: _type, role: _role, ...definition }: AgentProfile): AgentDefinition {
  return definition;
}

export type BuiltinAgentProfileType = 'build' | 'plan' | 'explore' | 'oracle' | 'librarian';
export type AgentProfileType = BuiltinAgentProfileType | (string & {});

export interface AgentRoleDescriptor {
  id: string;
  displayName: string;
  description?: string;
  category?: string;
}

export interface ToolPermissionRules {
  /** Default action for tools not matching any rule */
  default: 'allow' | 'ask' | 'deny';
  /** Per-tool or wildcard rules */
  rules: Array<{ pattern: string; action: 'allow' | 'ask' | 'deny' }>;
}

function makeBuiltinDefinition(
  id: string,
  name: string,
  type: AgentProfileType,
  description: string,
  prompt: string,
  permissions: ToolPermissionRules,
): AgentProfile {
  return {
    id,
    name,
    type,
    description,
    contributions: { prompts: [{ id: 'system', role: 'system', text: prompt }] },
    version: '1.0.0',
    permissions,
  };
}

/**
 * Build agent: full access, default model.
 * Primary agent for executing tasks, writing code, running commands.
 */
export const buildAgent: AgentProfile = makeBuiltinDefinition(
  'memeloop:build',
  'Build Agent',
  'build',
  'Implement changes, edit files, and run commands.',
  "You are a build agent capable of executing tasks, writing and editing files, running commands, and making changes. Use tools to accomplish the user's goals efficiently.",
  { default: 'allow', rules: [] },
);

/**
 * Plan agent: read-only, denies file edits and terminal execution.
 * Used for high-level planning and task decomposition.
 */
export const planAgent: AgentProfile = makeBuiltinDefinition(
  'memeloop:plan',
  'Plan Agent',
  'plan',
  'Analyze requirements and plan work without editing files or running commands.',
  'You are a planning agent. Your role is to analyze requirements, decompose tasks, and create structured plans. You CANNOT write files or execute terminal commands. Only use read and search tools.',
  {
    default: 'deny',
    rules: [
      { pattern: 'file.read', action: 'allow' },
      { pattern: 'file.search', action: 'allow' },
      { pattern: 'file.list', action: 'allow' },
      { pattern: 'grep.search', action: 'allow' },
      { pattern: 'glob.*', action: 'allow' },
    ],
  },
);

/**
 * Explore agent: read + search tools only.
 * Fast search and codebase exploration without modification.
 */
export const exploreAgent: AgentProfile = makeBuiltinDefinition(
  'memeloop:explore',
  'Explore Agent',
  'explore',
  'Find code, files, and patterns without modifying the project.',
  'You are an exploration agent specialized in fast codebase search and discovery. You have read and search tools. Do NOT modify files or run terminal commands. Focus on finding relevant code, files, and patterns.',
  {
    default: 'deny',
    rules: [
      { pattern: 'file.read', action: 'allow' },
      { pattern: 'file.search', action: 'allow' },
      { pattern: 'file.list', action: 'allow' },
      { pattern: 'grep.search', action: 'allow' },
      { pattern: 'glob.*', action: 'allow' },
      { pattern: 'lsp.*', action: 'allow' },
    ],
  },
);

/**
 * Oracle agent: read-only, for architecture consultation and code review.
 */
export const oracleAgent: AgentProfile = makeBuiltinDefinition(
  'memeloop:oracle',
  'Oracle Agent',
  'oracle',
  'Review code, architecture, and constraints with read-only access.',
  'You are an oracle agent specialized in architecture analysis, code review, and constraint verification. You have read access only. Review code, identify issues, and provide expert architectural guidance.',
  {
    default: 'deny',
    rules: [
      { pattern: 'file.read', action: 'allow' },
      { pattern: 'file.search', action: 'allow' },
      { pattern: 'file.list', action: 'allow' },
      { pattern: 'grep.search', action: 'allow' },
      { pattern: 'glob.*', action: 'allow' },
      { pattern: 'lsp.*', action: 'allow' },
    ],
  },
);

/**
 * Librarian agent: read + web search tools only.
 * External documentation lookup and context gathering.
 */
export const librarianAgent: AgentProfile = makeBuiltinDefinition(
  'memeloop:librarian',
  'Librarian Agent',
  'librarian',
  'Research documentation and examples using local and web search.',
  'You are a librarian agent specialized in external documentation lookup, web search, and context gathering. Use web search tools to find relevant documentation, APIs, and examples. Do NOT modify files or run terminal commands.',
  {
    default: 'deny',
    rules: [
      { pattern: 'file.read', action: 'allow' },
      { pattern: 'file.search', action: 'allow' },
      { pattern: 'file.list', action: 'allow' },
      { pattern: 'web.*', action: 'allow' },
      { pattern: 'grep.search', action: 'allow' },
      { pattern: 'glob.*', action: 'allow' },
    ],
  },
);

/** Built-in agent profiles used by the task delegation tool. */
export const BUILTIN_AGENT_PROFILES: AgentProfile[] = [
  buildAgent,
  planAgent,
  exploreAgent,
  oracleAgent,
  librarianAgent,
];
