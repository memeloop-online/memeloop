import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  configureRemoteAutostart,
  REMOTE_AUTOSTART_UNIT,
  renderRemoteAutostartUnit,
  type RemoteAutostartOptions,
} from '../autostart.js';

const enable = {
  action: 'enable',
  nodePath: '/opt/node bin/node',
  cliPath: '/opt/memeloop/cli.js',
  dataDir: '/data/node',
  fileBaseDir: '/work/项目',
  config: '/config/memeloop.json',
} as const;
const disable = { action: 'disable' } as const;

describe('remote autostart unit', () => {
  it('quotes words for systemd and disables environment and specifier expansion', () => {
    const text = renderRemoteAutostartUnit({
      ...enable,
      dataDir: '/data/100% %h $HOME ${PATH} "quoted" \\backslash',
      config: "/config/it's ; $(id) #.json",
    });
    expect(text.split('\n').find(line => line.startsWith('ExecStart='))).toBe(
      'ExecStart=:"/opt/node bin/node" "/opt/memeloop/cli.js" start ' +
        '--data-dir "/data/100%% %%h $HOME ${PATH} \\"quoted\\" \\\\backslash" ' +
        `--file-base-dir "/work/项目" --config "/config/it's ; $(id) #.json"`,
    );
    expect(text).toContain('[Service]\nType=simple\n');
    expect(text).toContain('\nRestart=on-failure\n');
    expect(text).toContain('[Install]\nWantedBy=default.target\n');
  });

  it.each(['dataDir', 'fileBaseDir', 'config', 'nodePath', 'cliPath'])('validates %s', key => {
    for (const invalid of ['', 'relative', 'C:\\bad', '/a\0b', '/a\r\nExecStart=/bin/false']) {
      expect(() => renderRemoteAutostartUnit({ ...enable, [key]: invalid })).toThrow(key);
    }
  });
});

describe('remote autostart user manager', () => {
  let root: string;
  let unit: string;
  let init: string;
  let calls: string[][];
  let fail: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-autostart-'));
    unit = path.join(root, 'systemd', 'user', REMOTE_AUTOSTART_UNIT);
    vi.stubEnv('XDG_CONFIG_HOME', root);
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    init = 'systemd';
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) =>
      file === '/proc/1/comm' ? `${init}\n` : read(file, options)
    );
    calls = [];
    fail = undefined;
    vi.spyOn(childProcess, 'execFileSync').mockImplementation((file, args) => {
      if (!Array.isArray(args)) throw new Error('Expected argv');
      calls.push([file, ...args]);
      if (args[1] === fail) throw new Error('mock systemctl failed');
      return Buffer.alloc(0);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('installs, re-enables, updates and removes only its own unit, without --now', () => {
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    const other = path.join(path.dirname(unit), 'memeloop.service');
    fs.writeFileSync(other, 'independent service');
    expect(configureRemoteAutostart(enable)).toEqual({ unitPath: unit, enabled: true, unitChanged: true });
    expect(fs.readFileSync(unit, 'utf8')).toBe(renderRemoteAutostartUnit(enable));
    expect(calls).toEqual([
      ['systemctl', '--user', 'show', '--property=Version', '--value'],
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', REMOTE_AUTOSTART_UNIT],
    ]);
    expect(configureRemoteAutostart(enable).unitChanged).toBe(false);
    expect(configureRemoteAutostart({ ...enable, dataDir: '/new' }).unitChanged).toBe(true);
    expect(fs.readFileSync(unit, 'utf8')).toContain('--data-dir "/new"');
    calls.length = 0;
    expect(configureRemoteAutostart(disable)).toEqual({ unitPath: unit, enabled: false, unitChanged: true });
    expect(configureRemoteAutostart(disable).unitChanged).toBe(false);
    expect(calls).toEqual([
      ['systemctl', '--user', 'disable', REMOTE_AUTOSTART_UNIT],
      ['systemctl', '--user', 'daemon-reload'],
    ]);
    expect(fs.readdirSync(path.dirname(unit))).toEqual(['memeloop.service']);
    expect(fs.readFileSync(other, 'utf8')).toBe('independent service');
  });

  it('never installs by default or creates directories on an absent disable', () => {
    expect(() => configureRemoteAutostart({} as RemoteAutostartOptions)).toThrow('explicit');
    expect(configureRemoteAutostart(disable).unitChanged).toBe(false);
    expect(() => configureRemoteAutostart({ ...enable, config: 'bad' })).toThrow('config');
    expect(calls).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('rejects sshd containers and unsupported platforms before any writes', () => {
    init = 'sshd';
    expect(() => configureRemoteAutostart(enable)).toThrow('PID 1');
    init = 'systemd';
    vi.mocked(os.platform).mockReturnValue('darwin');
    expect(() => configureRemoteAutostart(enable)).toThrow('Linux');
    expect(calls).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('does not replace or disable an unmanaged unit with the same name', () => {
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, 'existing service');
    for (const action of [enable, disable]) expect(() => configureRemoteAutostart(action)).toThrow('unmanaged');
    expect(fs.readFileSync(unit, 'utf8')).toBe('existing service');
    expect(calls).toEqual([]);
  });

  it('rejects a symlink at the destination', () => {
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.symlinkSync(root, unit, 'junction');
    expect(() => configureRemoteAutostart(enable)).toThrow('unmanaged');
    expect(() => configureRemoteAutostart(disable)).toThrow('unmanaged');
    expect(calls).toEqual([]);
  });

  it('preserves an unrelated default.target entry even with a managed unit', () => {
    configureRemoteAutostart(enable);
    calls.length = 0;
    const wants = path.join(path.dirname(unit), 'default.target.wants');
    fs.mkdirSync(wants);
    const conflict = path.join(wants, REMOTE_AUTOSTART_UNIT);
    fs.writeFileSync(conflict, 'unrelated');
    expect(() => configureRemoteAutostart(enable)).toThrow('unrelated');
    expect(() => configureRemoteAutostart(disable)).toThrow('unrelated');
    expect(fs.readFileSync(conflict, 'utf8')).toBe('unrelated');
    expect(fs.readFileSync(unit, 'utf8')).toBe(renderRemoteAutostartUnit(enable));
    expect(calls).toEqual([]);
  });

  it('checks the user manager before installation and restores the file after failures', () => {
    fail = 'show';
    expect(() => configureRemoteAutostart(enable)).toThrow('mock systemctl failed');
    expect(fs.readdirSync(root)).toEqual([]);
    fail = 'enable';
    expect(() => configureRemoteAutostart(enable)).toThrow('mock systemctl failed');
    expect(fs.readdirSync(path.dirname(unit))).toEqual([]);
    fail = undefined;
    configureRemoteAutostart(enable);
    fail = 'enable';
    expect(() => configureRemoteAutostart({ ...enable, dataDir: '/new' })).toThrow();
    fail = 'disable';
    expect(() => configureRemoteAutostart(disable)).toThrow();
    expect(fs.readFileSync(unit, 'utf8')).toBe(renderRemoteAutostartUnit(enable));
  });
});
