import { fileAnchor, MAX_WRITE_BYTES } from './fileSnapshot.js';

interface Change {
  start: number;
  end: number;
  text: string;
}

/** Map only requested boundaries. Even a file of 16 million newlines needs
 * O(edits) extra space. Every locator refers to the same unmodified text. */
function editLines(source: string, edits: unknown): string {
  if (!Array.isArray(edits) || !edits.length) throw new Error('Supply at least one line edit.');
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = source.slice(bom.length);
  const eol = body.match(/\r?\n/u)?.[0] ?? '\n';
  const boundaries = new Map<number, number>();
  const requests = edits.map((item: unknown) => {
    if (!item || typeof item !== 'object' || !('at' in item) || !('text' in item)) throw new Error('Use {at, text} for each edit.');
    const { text } = item;
    const at = typeof item.at === 'number' && Number.isSafeInteger(item.at) ? String(item.at) : item.at;
    if (typeof at !== 'string' || (text !== null && typeof text !== 'string')) throw new Error('Expected a line locator and text or null.');
    const match = /^(?:([<>])([1-9]\d*|\$)|([1-9]\d*)(?:-([1-9]\d*))?)$/u.exec(at);
    if (!match || at === '<$' || (match[1] && text === null)) throw new Error(`Invalid edit at ${at}.`);
    const first = at === '>$' ? 0 : Number(match[2] ?? match[3]);
    const last = Number(match[4] ?? first);
    if (last < first) throw new Error(`Reversed range ${at}.`);
    if (first) {
      boundaries.set(first, -1);
      boundaries.set(last + 1, -1);
    }
    return { at, first, last, side: match[1], text };
  });
  let line = 1;
  for (let start = 0; start < body.length; line++) {
    if (boundaries.has(line)) boundaries.set(line, start);
    const lf = body.indexOf('\n', start);
    start = lf === -1 ? body.length : lf + 1;
  }
  const eof = line;
  boundaries.set(eof, body.length);
  const changes: Change[] = requests.map(({ at, first, last, side, text }) => {
    if (at !== '>$' && (last >= eof || !Number.isSafeInteger(last)) && !(at === '<1' && !body)) {
      throw new Error(`Line ${at} is outside the file. Read the current numbered lines.`);
    }
    const start = at === '>$' ? body.length : boundaries.get(side === '>' ? last + 1 : first)!;
    const end = side ? start : boundaries.get(last + 1)!;
    if (text === null) return { start, end, text: '' };
    const prefix = start === body.length && body && !body.endsWith('\n') ? eol : '';
    const suffix = end < body.length || body.endsWith('\n') || text === '' || text.endsWith('\n') ? eol : '';
    return { start, end, text: prefix + text.replace(/\r?\n$/u, '').replaceAll(/\r?\n/gu, eol) + suffix };
  });
  changes.sort((a, b) => a.start - b.start || a.end - b.end);
  const parts = [bom];
  let offset = 0;
  for (const change of changes) {
    if (change.start < offset) throw new Error('Overlapping line edits. Use non-overlapping original line numbers.');
    parts.push(body.slice(offset, change.start), change.text);
    offset = change.end;
  }
  parts.push(body.slice(offset));
  return parts.join('');
}

/** Only transform the already verified bytes. file-write and file-edit share
 * the same commit path and never expand replacement-string metacharacters. */
export function editContent(bytes: Buffer, name: string, parameters: Record<string, unknown>): string {
  const content = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (typeof parameters.anchor === 'string') {
    const expected = fileAnchor(name, bytes);
    if (expected !== parameters.anchor) throw new Error(`Stale anchor for ${name}. Use file-read to get fresh lines before retrying.`);
    return editLines(content, parameters.edits);
  }
  const { oldString, newString, replaceAll = false } = parameters;
  if (typeof oldString !== 'string' || !oldString || typeof newString !== 'string' || typeof replaceAll !== 'boolean') {
    throw new TypeError('Expected nonempty oldString, string newString and optional boolean replaceAll.');
  }
  if (oldString === newString) throw new Error('oldString and newString must differ.');
  let count = 0;
  for (let index = content.indexOf(oldString); index !== -1; index = content.indexOf(oldString, index + oldString.length)) {
    if (++count > 1 && !replaceAll) throw new Error('oldString is not unique. Add context or set replaceAll: true.');
  }
  if (!count) throw new Error('oldString not found. Copy the exact text from file-read.');
  if (bytes.length + count * (Buffer.byteLength(newString) - Buffer.byteLength(oldString)) > MAX_WRITE_BYTES) {
    throw new Error(`Edited content exceeds ${MAX_WRITE_BYTES} byte limit.`);
  }
  return replaceAll ? content.replaceAll(oldString, () => newString) : content.replace(oldString, () => newString);
}
