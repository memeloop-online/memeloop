import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { WikiInstance } from './types.js';

export interface BootWikiOptions {
  /** Directory containing tiddlywiki.info. Omit for an in-memory Wiki with no filesystem adaptor. */
  path?: string;
  /** Trusted TW fields, including plugin tiddlers if desired. Preloaded before boot, not eval'ed by MemeLoop. */
  tiddlers?: readonly { title: string; [field: string]: unknown }[];
}

interface BootableWiki extends WikiInstance {
  preloadTiddler(fields: { title: string }): void;
  boot: { argv: string[]; boot(callback: (error?: Error) => void): void };
}

/** Boot TW without --listen or process.cwd() discovery. The caller owns the instance. */
export async function bootWiki(options: BootWikiOptions = {}): Promise<WikiInstance> {
  // TW interprets an absent directory argument as cwd. Never load a caller's
  // incidental workspace or its startup modules when only memory was requested.
  const path = options.path === undefined ? join(tmpdir(), `memeloop-memory-${randomUUID()}`) : resolve(options.path);
  if (options.path !== undefined && (!options.path.trim() || !(await stat(join(path, 'tiddlywiki.info'))).isFile())) {
    throw new TypeError('Expected a TiddlyWiki folder');
  }
  const { TiddlyWiki } = createRequire(import.meta.url)('tiddlywiki') as { TiddlyWiki: () => BootableWiki };
  const instance = TiddlyWiki();
  instance.boot.argv = [path];
  for (const fields of options.tiddlers ?? []) instance.preloadTiddler({ ...fields });
  await new Promise<void>((accept, reject) => {
    instance.boot.boot(error => {
      if (error) reject(error);
      else accept();
    });
  });
  return instance;
}
