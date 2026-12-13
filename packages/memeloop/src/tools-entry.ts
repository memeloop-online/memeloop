/** Browser-safe, runtime-scoped host tool registration APIs. */

export type {
  DefinedTool,
  InferToolSchema,
  PortableToolJsonSchema,
  ToolDefinition,
  ToolSchema,
  ToolSchemaInput,
  ToolSchemaSafeParseResult,
  ToolSchemaWithSafeParse,
} from './tools/defineToolTypes.js';
export { mergeAgentToolsIntoFrameworkConfig } from './tools/hostAgentTools.js';
export { ToolSchemaRegistry } from './tools/schemaRegistry.js';
export { ToolDefinitionRegistry } from './tools/toolRegistry.js';
export type { PromptConcatTool } from './tools/types.js';

export { disabledBuiltinToolIds, isConversationInboxDisabled } from './tools/defaultToolCapabilities.js';
