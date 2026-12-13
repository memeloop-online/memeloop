import type { ChatMessage } from './types.js';

/** Last relevant visible message wins. Tool activity invalidates an earlier answer. */
export function conversationTurnConclusionText(message: Pick<ChatMessage, 'role' | 'parts' | 'content' | 'toolCalls' | 'hidden'>): string | undefined {
  if (message.hidden || !['assistant', 'agent', 'tool'].includes(message.role)) return undefined;
  if (message.role === 'tool' || message.toolCalls?.length || message.parts.some(part => part.type === 'tool-call' || part.type === 'tool-result')) return '';
  return message.parts.some(part => part.type === 'text' && part.text.trim().length > 0) || message.parts.length === 0 ? message.content : '';
}

export interface TurnConclusionSqlRow {
  turnId: string;
  turnConclusionPreview: string;
}

/** One reverse indexed seek per distinct requested turn; only bounded text leaves SQLite.
 * `turnsSql` and column expressions are trusted host schema, never client input.
 * Parameters: conversationId, then the JSON turnId array when using the default source.
 */
export function conversationTurnConclusionSql(schema: {
  table: string;
  parts: string;
  toolCalls: string;
  visible: string;
  turnsSql?: string;
}): string {
  const { table, parts, toolCalls, visible } = schema;
  return `SELECT requested.turnId, COALESCE((
    SELECT CASE
      WHEN message.role = 'tool' THEN ''
      WHEN COALESCE(json_array_length(${toolCalls}), 0) > 0 THEN ''
      WHEN EXISTS (SELECT 1 FROM json_each(${parts}) AS part WHERE json_extract(part.value, '$.type') IN ('tool-call', 'tool-result')) THEN ''
      WHEN ${parts} IS NULL OR json_array_length(${parts}) = 0
        OR EXISTS (SELECT 1 FROM json_each(${parts}) AS part WHERE json_extract(part.value, '$.type') = 'text' AND length(trim(json_extract(part.value, '$.text'))) > 0)
        THEN substr(ltrim(message.content, char(9) || char(10) || char(13) || ' '), 1, 240)
      ELSE '' END
    FROM ${table} AS message
    WHERE message.conversationId = ? AND message.turnId = requested.turnId
      AND message.role IN ('assistant', 'agent', 'tool') AND ${visible}
    ORDER BY message.timestamp DESC, message.lamportClock DESC, message.originNodeId DESC, message.messageId DESC LIMIT 1
  ), '') AS turnConclusionPreview
  FROM (${schema.turnsSql ?? 'SELECT value AS turnId FROM json_each(?)'}) AS requested`;
}
