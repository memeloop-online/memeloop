/** SQL expressions are trusted host schema, never client input. Transform cached
 * legacy list JSON inside SQLite so heavy tool bodies/inputs do not cross IPC. */
export function lightweightToolListProjectionSql(source: string): string {
  const content = `json_extract(${source}, '$.content')`;
  const marker = `json_extract(${source}, '$.metadata.displayTruncation')`;
  return `CASE WHEN json_extract(${source}, '$.role') = 'tool'
      OR json_array_length(${source}, '$.metadata.toolActivity') > 0
    THEN json_set(${source},
      '$.content', CASE WHEN json_extract(${source}, '$.role') = 'tool' THEN '' ELSE ${content} END,
      '$.metadata.toolActivity', json(COALESCE((
        SELECT json_group_array(json(CASE WHEN json_type(activity.value, '$.input') IS NOT NULL
          THEN json_set(json_remove(activity.value, '$.input'), '$.inputTruncated', json('true')) ELSE activity.value END))
        FROM (SELECT value FROM json_each(${source}, '$.metadata.toolActivity') LIMIT 16) AS activity
      ), '[]')),
      '$.metadata.displayTruncation', json_object(
        'truncated', json('true'),
        'originalCharacterCount', COALESCE(json_extract(${marker}, '$.originalCharacterCount'), length(${content})),
        'originalEstimatedBytes', COALESCE(json_extract(${marker}, '$.originalEstimatedBytes'), length(CAST(${content} AS BLOB))),
        'originalEstimatedRenderRows', COALESCE(json_extract(${marker}, '$.originalEstimatedRenderRows'), length(${content}) - length(replace(${content}, char(10), '')) + 1),
        'contentTruncated', json(CASE WHEN json_extract(${marker}, '$.contentTruncated') = 1
          OR (json_extract(${source}, '$.role') = 'tool' AND length(${content}) > 0) THEN 'true' ELSE 'false' END),
        'omittedFields', json(COALESCE(json_extract(${marker}, '$.omittedFields'), '[]')),
        'capability', 'detail'))
    ELSE ${source} END`;
}
