import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { editContent } from './fileEdit.js';
import { fileAnchor, type FileContext, MAX_WRITE_BYTES, snapshot } from './fileSnapshot.js';
import { workspacePath } from './fileToolPath.js';

const changed = 'File changed while writing. Check the current file before retrying.';

/** Stage next to the target so an interrupted write cannot truncate the original.
 * No await between the final check and rename: two CLI updates cannot both
 * commit against the same snapshot. */
async function replaceFile(
  full: string,
  initial: fs.BigIntStats | undefined,
  bytes: Buffer,
  context: FileContext,
  verify: () => void,
): Promise<void> {
  const temporary = path.join(path.dirname(full), `.memeloop-${randomUUID()}.tmp`);
  const handle = await fs.promises.open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes, { signal: context.signal });
      if (initial) await handle.chmod(Number(initial.mode & 0o777n));
    } finally {
      await handle.close();
    }
    context.signal?.throwIfAborted();
    verify();
    const current = fs.lstatSync(full, { bigint: true, throwIfNoEntry: false });
    if (initial ? !current || snapshot(current) !== snapshot(initial) : current) throw new Error(changed);
    fs.renameSync(temporary, full);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
}

export async function fileWriteImpl(parameters: Record<string, unknown>, context: FileContext, edit = false) {
  const { signal, root } = context;
  signal?.throwIfAborted();
  try {
    const { anchor, content } = parameters;
    let target = parameters.path;
    if (edit && (anchor !== undefined || parameters.edits !== undefined)) {
      if (typeof anchor !== 'string' || !/^.+#[0-9A-F]{8}$/u.test(anchor) || Object.keys(parameters).some(key => key !== 'anchor' && key !== 'edits')) {
        throw new Error('For line edits pass {anchor, edits} using the path#hash from file-read.');
      }
      target = anchor.slice(0, -9);
    }
    const { full, name } = workspacePath(target, root, !edit);
    const verify = () => {
      if (workspacePath(target, root, !edit).full !== full) throw new Error(changed);
    };
    const initial = fs.lstatSync(full, { bigint: true, throwIfNoEntry: false });
    if (initial && (!initial.isFile() || initial.size > BigInt(MAX_WRITE_BYTES))) throw new Error('Not an editable regular file.');
    let bytes: Buffer;
    if (!edit) {
      if (typeof content !== 'string' || Object.keys(parameters).some(key => key !== 'path' && key !== 'content')) {
        throw new TypeError('file-write takes only {path, content} and replaces existing contents.');
      }
      if (Buffer.byteLength(content) > MAX_WRITE_BYTES) throw new Error(`Content exceeds ${MAX_WRITE_BYTES} byte limit.`);
      bytes = Buffer.from(content);
      if (!initial) await fs.promises.mkdir(path.dirname(full), { recursive: true });
    } else {
      if (!initial) throw new Error('Missing file. Use file-write to create it.');
      const input = await fs.promises.open(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const current = Buffer.alloc(Number(initial.size));
      try {
        if (snapshot(await input.stat({ bigint: true })) !== snapshot(initial)) throw new Error(changed);
        for (let position = 0; position < current.length;) {
          signal?.throwIfAborted();
          const { bytesRead } = await input.read(current, position, current.length - position, position);
          if (!bytesRead) throw new Error(changed);
          position += bytesRead;
        }
      } finally {
        await input.close();
      }
      bytes = Buffer.from(editContent(current, name, parameters));
      if (bytes.length > MAX_WRITE_BYTES) throw new Error(`Edited content exceeds ${MAX_WRITE_BYTES} byte limit.`);
    }
    signal?.throwIfAborted();
    verify();
    await replaceFile(full, initial, bytes, context, verify);
    context.pages?.delete(full);
    const receipt = { ok: true, path: name, byteLength: bytes.length, anchor: fileAnchor(name, bytes) };
    return { ...receipt, result: receipt };
  } catch (error) {
    signal?.throwIfAborted();
    return { error: String(error) };
  }
}
