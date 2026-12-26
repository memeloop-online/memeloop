import { MAX_WRITE_BYTES } from './fileHashStore.js';

/** Only transform the already verified bytes. file.write and file.edit share
 * the same commit path and never expand replacement-string metacharacters. */
export function editContent(bytes: Buffer, parameters: Record<string, unknown>): string {
  const { oldString, newString, replaceAll = false } = parameters;
  if (typeof oldString !== 'string' || !oldString || typeof newString !== 'string' || typeof replaceAll !== 'boolean') {
    throw new TypeError('Expected nonempty oldString, string newString and optional boolean replaceAll.');
  }
  if (oldString === newString) throw new Error('oldString and newString must differ.');
  const content = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let count = 0;
  for (let index = content.indexOf(oldString); index !== -1; index = content.indexOf(oldString, index + oldString.length)) {
    if (++count > 1 && !replaceAll) throw new Error('oldString is not unique. Add context or set replaceAll: true.');
  }
  if (!count) throw new Error('oldString not found. Copy the exact text from file.read.');
  if (bytes.length + count * (Buffer.byteLength(newString) - Buffer.byteLength(oldString)) > MAX_WRITE_BYTES) {
    throw new Error(`Edited content exceeds ${MAX_WRITE_BYTES} byte limit.`);
  }
  return replaceAll ? content.replaceAll(oldString, () => newString) : content.replace(oldString, () => newString);
}
