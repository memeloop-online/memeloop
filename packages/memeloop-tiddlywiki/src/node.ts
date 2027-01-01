import { randomUUID } from 'node:crypto';
import { type FSWatcher, lstatSync, watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';
import type { WikiInstance, WikiTiddler } from './types.js';

export * from './web.js';
export * from './webServer.js';

export interface BootWikiOptions {
  /** Directory containing tiddlywiki.info. Omit for an in-memory Wiki with no filesystem adaptor. */
  path?: string;
  /** Load the bundled filesystem plugin for a writable disk Wiki, without editing its info file. */
  filesystem?: boolean;
  /** Trusted TW fields, including plugin tiddlers if desired. Preloaded before boot, not eval'ed by MemeLoop. */
  tiddlers?: readonly { title: string; [field: string]: unknown }[];
}

interface BootableWiki extends DiskWiki {
  preloadTiddler(fields: { title: string; [field: string]: unknown }): void;
  boot: DiskWiki['boot'] & { argv: string[]; boot(callback: (error?: Error) => void): void };
}

type FileInfo = { filepath: string; isEditableFile?: boolean; originalpath?: string };
type Done = (error?: unknown) => void;
interface FileSystemAdaptor {
  name: string;
  saveTiddler(tiddler: WikiTiddler, done: Done, options: { tiddlerInfo: { adaptorInfo?: FileInfo } }): void;
  deleteTiddler(title: string, done: Done): void;
  removeTiddlerFileInfo(title: string): void;
}

interface DiskWiki extends WikiInstance {
  boot: {
    files: Record<string, FileInfo>;
    wikiPath: string;
    wikiTiddlersPath?: string;
    wikiInfo?: { config?: { 'retain-original-tiddler-path'?: boolean } };
    excludeRegExp: RegExp;
  };
  loadTiddlersFromPath(path: string): (FileInfo & { tiddlers: WikiTiddler['fields'][] })[];
  wiki: WikiInstance['wiki'] & { deleteTiddler(title: string): void };
  syncadaptor?: FileSystemAdaptor;
  syncer: {
    numTasksInProgress: number;
    tiddlerInfo: Record<string, { changeCount: number }>;
    storeTiddler(fields: WikiTiddler['fields']): void;
  };
}

function adaptorWrite(write: (done: Done) => void) {
  return new Promise<void>((resolve, reject) => {
    write(error => {
      if (error) reject(error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'Wiki filesystem write failed', { cause: error }));
      else resolve();
    });
  });
}

/** Await the live TiddlyWiki adaptor; do not start another syncer or serialize files ourselves. */
export function openWikiFileSystem(instance: WikiInstance, options: { watch?: boolean } = {}) {
  const tw = instance as DiskWiki;
  const files = tw.syncadaptor;
  const directory = tw.boot.wikiTiddlersPath;
  if (!directory || files?.name !== 'filesystem') throw new Error('Expected the TiddlyWiki filesystem adaptor');
  // Watch the parent: TW removes even the tiddlers directory on last delete.
  // Keep only pending invalidations, never a parallel title/file index.
  const changed = new Set<string>();
  let watcher: FSWatcher | undefined;
  if (options.watch) {
    try {
      watcher = watch(tw.boot.wikiPath, { recursive: true, persistent: false }, (event, name) => {
        const path = name ? resolve(tw.boot.wikiPath, name.replace(/\.meta$/, '')) : directory;
        if (path !== directory && !path.startsWith(directory + sep)) return;
        // Windows also reports a directory timestamp change for each new child.
        if (name && event === 'change' && (path === directory || lstatSync(path, { throwIfNoEntry: false })?.isDirectory())) return;
        if (relative(directory, path).split(sep).some(part => part === 'plugin.info' || tw.boot.excludeRegExp.test(part))) return;
        changed.add(path);
      });
      watcher.on('error', () => {
        watcher?.close();
        watcher = undefined;
      });
    } catch {
      // Filesystems without notifications use the native directory loader.
    }
  }
  function forget(title: string) {
    delete tw.syncer.tiddlerInfo[title];
    tw.wiki.deleteTiddler(title);
  }
  function fileInfo(title: string) {
    const info = tw.boot.files[title];
    // An adaptor save may clean up the old file. Never remove sibling entries
    // from a multi-tiddler import as a side effect of editing a single title.
    if (info && Object.keys(tw.boot.files).some(other => other !== title && tw.boot.files[other].filepath === info.filepath)) {
      throw new Error('Cannot edit one tiddler in a shared file');
    }
    return info;
  }
  return {
    close() {
      watcher?.close();
    },
    async refresh() {
      // Let queued filesystem notifications through even after a synchronous
      // external write, and don't read a half-written native Syncer save.
      await setImmediate();
      await setImmediate();
      while (tw.syncer.numTasksInProgress) await setTimeout(1);
      if (!watcher) changed.add(directory);
      if (!changed.size) return;
      const parentChanged = (path: string) => {
        while (path.startsWith(directory + sep)) {
          path = dirname(path);
          if (changed.has(path)) return true;
        }
        return false;
      };
      const loaded = [...changed].flatMap(path => parentChanged(path) ? [] : tw.loadTiddlersFromPath(path));
      const stale = new Set<string>();
      for (const title in tw.boot.files) {
        const { filepath } = tw.boot.files[title];
        if (changed.has(filepath) || parentChanged(filepath)) stale.add(title);
      }
      for (const { tiddlers, ...info } of loaded) {
        if (info.filepath && (info.isEditableFile || tw.boot.wikiInfo?.config?.['retain-original-tiddler-path'])) {
          info.isEditableFile = true;
          info.originalpath = relative(directory, info.filepath);
        }
        for (const fields of tiddlers) {
          const { title } = fields;
          if (!title) continue;
          stale.delete(title);
          const previous = tw.boot.files[title];
          const current = tw.wiki.getTiddler(title);
          if (previous?.filepath === info.filepath && current) {
            // Ignore echoes of our own saves, including throttled plugin edits.
            if (tw.wiki.getChangeCount(title) > tw.syncer.tiddlerInfo[title]?.changeCount) continue;
            const incoming = new tw.Tiddler(fields) as WikiTiddler & { isEqual(other: WikiTiddler): boolean };
            if (incoming.isEqual(current)) continue;
          }
          if (info.filepath) tw.boot.files[title] = info;
          tw.syncer.storeTiddler(fields);
        }
      }
      for (const title of stale) {
        files.removeTiddlerFileInfo(title);
        forget(title);
      }
      changed.clear();
    },
    async save(tiddler: WikiTiddler) {
      const adaptorInfo = fileInfo(tiddler.fields.title);
      await adaptorWrite(done => {
        files.saveTiddler(tiddler, done, { tiddlerInfo: { adaptorInfo } });
      });
      tw.syncer.storeTiddler(tiddler.fields);
    },
    async remove(title: string) {
      if (!fileInfo(title)) return false;
      await adaptorWrite(done => {
        files.deleteTiddler(title, done);
      });
      // TW reports some unlink permission errors via displayError, not done.
      if (tw.boot.files[title]) throw new Error(`TiddlyWiki could not delete ${title}`);
      forget(title);
      return true;
    },
  };
}

/** Boot TW without --listen or process.cwd() discovery. The caller owns the instance. */
export async function bootWiki(options: BootWikiOptions = {}): Promise<WikiInstance> {
  // TW interprets an absent directory argument as cwd. Never load a caller's
  // incidental workspace or its startup modules when only memory was requested.
  const path = options.path === undefined ? join(tmpdir(), `memeloop-memory-${randomUUID()}`) : resolve(options.path);
  if (options.path !== undefined && (!options.path.trim() || !(await stat(join(path, 'tiddlywiki.info'))).isFile())) {
    throw new TypeError('Expected a TiddlyWiki folder');
  }
  const load = createRequire(import.meta.url);
  const { TiddlyWiki } = load('tiddlywiki') as { TiddlyWiki: (prefix: unknown) => BootableWiki };
  // Hosts such as Electron may also expose a DOM. This entry point always
  // boots the server, including when the host has a window and document.
  const { bootprefix } = load('tiddlywiki/boot/bootprefix.js') as { bootprefix: (environment: { browser: null }) => unknown };
  const instance = TiddlyWiki(bootprefix({ browser: null }));
  const filesystem = options.path && options.filesystem;
  instance.boot.argv = filesystem
    ? [
      '+plugins/tiddlywiki/filesystem',
      '+plugins/tiddlywiki/tiddlyweb',
      '+themes/tiddlywiki/vanilla',
      '+themes/tiddlywiki/snowwhite',
      path,
    ]
    : [path];
  for (const fields of options.tiddlers ?? []) instance.preloadTiddler({ ...fields });
  await new Promise<void>((accept, reject) => {
    instance.boot.boot(error => {
      if (error) {
        reject(error);
        return;
      }
      // TW opens the initial story after the Syncer takes its snapshot. This
      // startup navigation is not an edit; leave subsequent actions to TW.
      const story = instance.wiki.getTiddler('$:/StoryList');
      if (filesystem && story) instance.syncer.storeTiddler(story.fields);
      accept();
    });
  });
  return instance;
}
