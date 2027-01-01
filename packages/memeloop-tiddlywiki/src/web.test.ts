import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { bootWiki, packWikiResponse, serveWikiRequest, unpackWikiResponse, wikiWebRpc as nodeRpc } from './node.js';
import { wikiWebRpc } from './web.js';

it('shares the portable request contract with the server', () => {
  expect(nodeRpc).toBe(wikiWebRpc);
  expect(wikiWebRpc.method).toBe('memeloop.wiki.request');
  for (const path of ['/', '/status', '/recipes/default/tiddlers/Notes%2F%E6%97%A5%E6%8A%A5?x=1']) {
    expect(() => {
      wikiWebRpc.assertParameters({ workspaceId: 'default', method: 'GET', path });
    }).not.toThrow();
  }
});

it.each(['', 'relative', 'https://example.org/', '//host', '/\\host', '/a\\b', '/a\r', '/a\n', '/a\0b'])(
  'rejects invalid paths before dispatch: %j',
  async (path) => {
    const request = { workspaceId: 'default', method: 'GET' as const, path };
    expect(() => {
      wikiWebRpc.assertParameters(request);
    }).toThrow('invalid_wiki_request');
    await expect(serveWikiRequest({} as Awaited<ReturnType<typeof bootWiki>>, request)).rejects.toThrow('invalid_wiki_request');
  },
);

it('serves a genuine TiddlyWeb client, persists browser writes and renders transclusions in the same wiki', async () => {
  const path = await mkdtemp(join(tmpdir(), 'meme-web-'));
  await writeFile(join(path, 'tiddlywiki.info'), '{}');
  const wiki = await bootWiki({ path, filesystem: true });
  const call = (method: 'GET' | 'PUT' | 'RENDER', path: string, body?: string) => serveWikiRequest(wiki, { workspaceId: 'default', method, path, body });
  const html = await call('GET', '/');
  expect(html.body).toContain('$:/plugins/tiddlywiki/tiddlyweb');
  expect(html.body).toContain('$:/themes/tiddlywiki/vanilla');
  expect((await unpackWikiResponse(await packWikiResponse(html))).body).toEqual(html.body);
  expect(JSON.parse((await call('GET', '/status')).body).read_only).toBe(false);
  const title = 'Notes/日报';
  const endpoint = '/recipes/default/tiddlers/' + encodeURIComponent(title);
  expect((await call('PUT', endpoint, JSON.stringify({ title, text: 'first note' }))).status).toBe(204);
  expect((await call('RENDER', '/', '!! Heading\n{{Notes/日报}}')).body).toContain('first note');
  expect(JSON.parse((await call('GET', endpoint)).body).text).toBe('first note');
  await vi.waitFor(async () => {
    expect((await readdir(join(path, 'tiddlers'))).some(name => name.endsWith('.tid'))).toBe(true);
  }, { timeout: 5000 });
  const reopened = await bootWiki({ path, filesystem: true });
  expect(reopened.wiki.getTiddler(title)?.fields.text).toBe('first note');
}, 15000);
