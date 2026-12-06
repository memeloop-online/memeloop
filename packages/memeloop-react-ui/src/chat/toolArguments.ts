/** Format tool values as labelled lines, keeping commands, queries and filters intact. */
export function formatToolArguments(value: unknown): string {
  function lines(input: unknown, padding: string, label = ''): string[] {
    const prefix = padding + (label ? `${label}: ` : '');
    if (input == null || input === '') return [];
    if (typeof input === 'string' || typeof input === 'number' || typeof input === 'boolean') return [`${prefix}${input}`];
    if (typeof input !== 'object') return [];
    const entries = Array.isArray(input)
      ? input.flatMap((item, index) => lines(item, padding + '  ', String(index + 1)))
      : Object.entries(input).flatMap(([key, item]) => lines(item, label ? padding + '  ' : padding, key));
    return label && entries.length ? [`${padding}${label}:`, ...entries] : entries;
  }
  return lines(value, '').join('\n');
}

export function formatToolArgumentPreview(serialized: string | undefined): string {
  if (serialized === undefined) return '';
  try {
    return formatToolArguments(JSON.parse(serialized));
  } catch {
    return serialized;
  }
}
