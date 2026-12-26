import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { editContent } from './fileEdit.js';
import { contentVersion, type FileContext, MAX_WRITE_BYTES, readKey, snapshot } from './fileHashStore.js';
import { workspacePath } from './fileToolPath.js';

const changed = 'File changed since file.read. Re-read its content before updating.';

/** Stage next to the target so an interrupted write cannot truncate the original.
 * No await between the final check and rename: two CLI updates cannot both
 * commit against the same snapshot. */
async function replaceFile(
  full: string,
  initial: fs.BigIntStats,
  bytes: Buffer,
  context: FileContext,
  verify: () => void,
): Promise<void> {
  const temporary = path.join(path.dirname(full), `.memeloop-${randomUUID()}.tmp`);
  const handle = await fs.promises.open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes, { signal: context.signal });
      await handle.chmod(Number(initial.mode & 0o777n));
    } finally {
      await handle.close();
    }
    context.signal?.throwIfAborted();
    verify();
    if (snapshot(fs.lstatSync(full, { bigint: true })) !== snapshot(initial)) throw new Error(changed);
    fs.renameSync(temporary, full);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
}

export async function fileWriteImpl(parameters: Record<string, unknown>, context: FileContext, edit = false) {
  const { signal, root, reads } = context;
  signal?.throwIfAborted();
  try {
    const { overwrite = false, content, expectedVersion } = parameters;
    if (typeof overwrite !== 'boolean') throw new TypeError('overwrite must be a boolean.');
    const creating = !edit && !overwrite;
    if (creating && expectedVersion !== undefined) throw new Error('Set overwrite: true to update an existing file.');
    if (!edit) {
      if (typeof content !== 'string') throw new TypeError("Missing or invalid 'content' (string).");
      if (Buffer.byteLength(content) > MAX_WRITE_BYTES) throw new Error(`Content exceeds ${MAX_WRITE_BYTES} byte limit.`);
    }
    const { full, name } = workspacePath(parameters.path, root, creating);
    const key = readKey(full, context);
    let bytes: Buffer;
    if (creating) {
      bytes = Buffer.from(content as string);
      await fs.promises.mkdir(path.dirname(full), { recursive: true });
      signal?.throwIfAborted();
      if (workspacePath(parameters.path, root, true).full !== full) throw new Error(changed);
      // O_EXCL is the existence check. Never fall back to a truncating open.
      await fs.promises.writeFile(full, bytes, { flag: 'wx', signal });
    } else {
      const verify = () => {
        reads.require(key, expectedVersion);
        if (workspacePath(parameters.path, root).full !== full) throw new Error(changed);
      };
      verify();
      const initial = fs.lstatSync(full, { bigint: true });
      if (!initial.isFile() || initial.size > BigInt(MAX_WRITE_BYTES)) throw new Error('Not an editable regular file.');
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
      if (contentVersion(current) !== expectedVersion) throw new Error(changed);
      bytes = Buffer.from(edit ? editContent(current, parameters) : content as string);
      await replaceFile(full, initial, bytes, context, verify);
    }
    reads.forget(key);
    const receipt = { ok: true, path: name, byteLength: bytes.length, version: contentVersion(bytes) };
    return { ...receipt, result: receipt };
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return { error: 'File already exists. Use file.read, then file.edit or file.write with overwrite: true and expectedVersion.' };
    }
    return { error: String(error) };
  }
}
