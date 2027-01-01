import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import type { WikiInstance } from './types.js';
import { type WikiWebRequest, type WikiWebResponse, wikiWebRpc } from './web.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);

/** Keep the browser's single-file HTML and large pages off the wire as plain JSON strings. */
export async function packWikiResponse(response: WikiWebResponse): Promise<WikiWebResponse> {
  if (response.body.length < 4096) return response;
  return { ...response, gzip: true, body: (await compress(response.body)).toString('base64') };
}

export async function unpackWikiResponse(response: WikiWebResponse): Promise<WikiWebResponse> {
  if (!response.gzip) return response;
  const { status, headers, body } = response;
  return { status, headers, body: (await decompress(Buffer.from(body, 'base64'))).toString('utf8') };
}

interface Server {
  requestHandler(request: Readable, response: unknown, options: { wiki: WikiInstance['wiki'] }): void;
}
const servers = new WeakMap<WikiInstance, Server>();
function serverFor(tw: WikiInstance) {
  let server = servers.get(tw);
  if (!server) {
    const { Server } = tw.modules.execute('$:/core/modules/server/server.js', '') as unknown as {
      Server: new(options: { wiki: WikiInstance['wiki'] }) => Server;
    };
    server = new Server({ wiki: tw.wiki });
    servers.set(tw, server);
  }
  return server;
}

/** TiddlyWiki's ordinary web server and TiddlyWeb routes, without opening a TCP port. */
export async function serveWikiRequest(tw: WikiInstance, request: WikiWebRequest): Promise<WikiWebResponse> {
  wikiWebRpc.assertParameters(request);
  const { method, path, body = '' } = request;
  if (method === 'RENDER') {
    const wiki = tw.wiki as WikiInstance['wiki'] & { renderText(output: string, input: string, text: string): string };
    return { status: 200, headers: { 'Content-Type': 'text/html' }, body: wiki.renderText('text/html', 'text/vnd.tiddlywiki', body) };
  }
  if (method === 'PUT') {
    const fields = JSON.parse(body) as unknown;
    if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('invalid_wiki_fields');
  }
  return new Promise<WikiWebResponse>((resolve, reject) => {
    const stream = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
      url: path,
      method,
      headers: { 'x-requested-with': 'TiddlyWiki' },
    });
    let status = 200;
    let headers: Record<string, string> = {};
    const output = {
      writeHead(code: number, reason?: string | Record<string, string>, fields?: Record<string, string>) {
        status = code;
        headers = typeof reason === 'object' ? reason : fields ?? {};
      },
      end(data?: string | Buffer) {
        resolve({ status, headers, body: data?.toString() ?? '' });
      },
    };
    stream.on('error', reject);
    serverFor(tw).requestHandler(stream, output, { wiki: tw.wiki });
  });
}
