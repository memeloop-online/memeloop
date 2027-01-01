import fs from 'node:fs';
import path from 'node:path';

/** Direct children keep their short IDs. External Wikis need no path registry. */
export function resolveWikiFolder(base: string, id: string) {
  if (!id.trim() || id.includes('\0') || (!path.isAbsolute(id) && (id !== id.trim() || /[\\/:*?"<>|]|[.]$/.test(id)))) {
    throw new Error('Invalid wikiId: wikiId escapes base path or is not a folder name');
  }
  const directory = path.resolve(base, id);
  const title = path.basename(directory);
  if (!title || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(title)) throw new Error('Invalid Wiki folder');
  const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error('Wiki folder must be a real directory');
  const workspaceId = path.relative(base, path.dirname(directory)) === '' ? title : directory;
  return { directory, workspaceId };
}

export function isWikiFolder(directory: string): boolean {
  return fs.lstatSync(path.join(directory, 'tiddlywiki.info'), { throwIfNoEntry: false })?.isFile() === true;
}

export function initializeWiki(directory: string) {
  if (isWikiFolder(directory)) return;
  if (fs.existsSync(directory) && fs.readdirSync(directory).length) throw new Error('Wiki folder already exists and is not empty');
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(path.join(directory, 'tiddlers'));
  fs.writeFileSync(path.join(directory, 'tiddlywiki.info'), JSON.stringify({ description: 'MemeLoop agent Wiki' }), { flag: 'wx' });
}
