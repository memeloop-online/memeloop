import type { DeviceNetworkService } from 'memeloop/device-network/portable';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { expect } from 'vitest';
import { fetchWikiGitBundle, readWikiGit, type WikiGitHost } from '../index.js';

export async function gitFixture() {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'memeloop-wiki-git-'));
  const repo = join(root, 'source.git');
  const nonce = randomUUID();
  const environment = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: root,
    TMP: root,
    GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  function git(arguments_: string[], input?: Uint8Array | string): Promise<Buffer> {
    return new Promise((resolveOutput, reject) => {
      const child = execFile('git', arguments_, { env: environment, cwd: root, encoding: 'buffer', windowsHide: true }, (error, output) => {
        if (error) reject(new Error('fixture_git_failed', { cause: error }));
        else resolveOutput(output);
      });
      child.stdin?.end(input);
    });
  }
  async function commit(previous?: string) {
    const payload = randomBytes(320 * 1024);
    const object = async (arguments_: string[], input?: Uint8Array | string) => (await git(['-C', repo, ...arguments_], input)).toString().trim();
    const blob = await object(['hash-object', '-w', '--stdin'], payload);
    const tree = await object(['mktree'], `100644 blob ${blob}\tpayload.bin\n`);
    const head = await object(['commit-tree', tree, '-m', 'fixture', ...(previous ? ['-p', previous] : [])]);
    await object(['update-ref', 'refs/heads/main', head]);
    return { head, payload };
  }

  // Test-only host. Neither the executable, directory nor arguments come from the wire.
  const read: WikiGitHost['read'] = async function*({ operation, body, signal }) {
    const advertise = operation === 'advertise-upload-pack';
    const child = spawn('git', ['upload-pack', '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), repo], {
      env: environment,
      cwd: root,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const closed = once(child, 'close');
    const stop = () => {
      child.kill();
    };
    child.stdin.once('error', stop);
    signal.addEventListener('abort', stop, { once: true });
    try {
      // --advertise-refs never reads stdin and may have already exited on Linux.
      child.stdin.end(advertise ? undefined : body);
      if (advertise) yield Buffer.from('001e# service=git-upload-pack\n0000');
      for await (const chunk of child.stdout) yield chunk as Buffer;
      if ((await closed)[0] !== 0) throw new Error('upload_pack_failed');
    } finally {
      signal.removeEventListener('abort', stop);
      if (child.exitCode === null) child.kill();
      await closed;
    }
  };

  async function exercise(network: DeviceNetworkService, peerId: string) {
    await git(['init', '--bare', '--initial-branch=main', repo]);
    const first = await commit();
    const server = createServer((request, response) => {
      const advertise = request.method === 'GET' && request.url === '/wiki/info/refs?service=git-upload-pack';
      const upload = request.method === 'POST' && request.url === '/wiki/git-upload-pack';
      if (request.headers['x-fixture'] !== nonce || (!advertise && !upload)) {
        response.writeHead(403).end();
        return;
      }
      const run = async () => {
        const operation = advertise
          ? { operation: 'advertise-upload-pack' as const }
          : { operation: 'upload-pack' as const, body: await buffer(request) };
        response.setHeader('Content-Type', `application/x-git-upload-pack-${advertise ? 'advertisement' : 'result'}`);
        await pipeline(readWikiGit(network, peerId, { workspaceId: 'wiki-1', ...operation }), response);
      };
      void run().catch(() => {
        response.destroy();
      });
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing_test_listener');
      const flags = ['-c', 'protocol.version=0', '-c', `http.extraHeader=X-Fixture: ${nonce}`];
      await git([...flags, 'clone', `http://127.0.0.1:${address.port}/wiki`, 'client']);
      expect((await readFile(join(root, 'client', 'payload.bin'))).equals(first.payload)).toBe(true);
      await git(['clone', '--no-local', 'client', 'mobile']);
      const second = await commit(first.head);
      const received = join(root, 'from-peer.bundle');
      const status = await fetchWikiGitBundle(network, peerId, { workspaceId: 'wiki-1', have: first.head }, bytes => appendFile(received, bytes));
      expect(status).toBe('downloaded');
      await git(['-C', 'mobile', 'bundle', 'verify', received]);
      await git(['-C', 'mobile', 'fetch', received, 'refs/heads/main:refs/remotes/paired/main']);
      expect((await git(['-C', 'mobile', 'rev-parse', 'paired/main'])).toString().trim()).toBe(second.head);
      expect((await git(['-C', 'mobile', 'show', 'paired/main:payload.bin'])).equals(second.payload)).toBe(true);
      await git([...flags, '-C', 'client', 'fetch', 'origin']);
      expect((await git(['-C', 'client', 'rev-parse', 'origin/main'])).toString().trim()).toBe(second.head);
      expect((await git(['-C', 'client', 'show', 'origin/main:payload.bin'])).equals(second.payload)).toBe(true);
      await git(['-C', 'client', 'fsck', '--strict']);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
  return {
    read,
    async bundle({ have }: { have: string }) {
      const bytes = await git(['-C', repo, 'bundle', 'create', '--version=2', '-', 'refs/heads/main', `^${have}`]);
      return (async function*() {
        yield bytes;
      })();
    },
    exercise,
    async dispose() {
      if (dirname(root) !== parent) throw new Error('invalid_fixture_root');
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}
