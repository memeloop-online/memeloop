import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REMOTE_AUTOSTART_UNIT = 'memeloop-remote.service';
const marker = '# Managed by memeloop remote autostart v1\n';

export interface RemoteAutostartPaths {
  nodePath: string;
  cliPath: string;
  dataDir: string;
  fileBaseDir: string;
  config: string;
}

export type RemoteAutostartOptions =
  | ({ action: 'enable' } & RemoteAutostartPaths)
  | { action: 'disable' };

export interface RemoteAutostartResult {
  unitPath: string;
  enabled: boolean;
  /** Indicates changes to the unit file, not whether the process is running. */
  unitChanged: boolean;
}

function argument(name: string, value: string): string {
  if (typeof value !== 'string' || !path.posix.isAbsolute(value) || /\p{Cc}/u.test(value)) {
    throw new Error(`${name} must be an absolute Linux path without control characters`);
  }
  // systemd.exec quoting, not shell quoting. ':' on ExecStart suppresses $ expansion;
  // systemd specifiers (%) are expanded independently, even inside quoted words.
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
}

export function renderRemoteAutostartUnit(paths: RemoteAutostartPaths): string {
  const command = [
    argument('nodePath', paths.nodePath),
    argument('cliPath', paths.cliPath),
    'start',
    '--data-dir', argument('dataDir', paths.dataDir),
    '--file-base-dir', argument('fileBaseDir', paths.fileBaseDir),
    '--config', argument('config', paths.config),
  ].join(' ');
  return `${marker}[Unit]
Description=MemeLoop remote node

[Service]
Type=simple
ExecStart=:${command}
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
`;
}

function systemctl(...arguments_: string[]): void {
  childProcess.execFileSync('systemctl', ['--user', ...arguments_], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
  });
}

function readManagedUnit(unitPath: string): string | undefined {
  const stat = fs.lstatSync(unitPath, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isFile() && stat.size <= 64 * 1024) {
    const text = fs.readFileSync(unitPath, 'utf8');
    if (text.startsWith(marker)) return text;
  }
  throw new Error(`Refusing to modify an unmanaged unit: ${unitPath}`);
}

function checkInstallLink(unitPath: string): void {
  const wants = path.join(path.dirname(unitPath), 'default.target.wants');
  const link = path.join(wants, REMOTE_AUTOSTART_UNIT);
  const stat = fs.lstatSync(link, { throwIfNoEntry: false });
  if (stat && (!stat.isSymbolicLink() || path.resolve(wants, fs.readlinkSync(link)) !== unitPath)) {
    throw new Error(`Refusing to modify an unrelated autostart link: ${link}`);
  }
}

function publishUnit(unitPath: string, text: string, previous: string | undefined): void {
  const temporary = `${unitPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    if (previous === undefined) {
      // A competing first install must not replace a unit it has never inspected.
      fs.linkSync(temporary, unitPath);
    } else {
      if (readManagedUnit(unitPath) !== previous) throw new Error('Autostart unit changed concurrently');
      fs.renameSync(temporary, unitPath);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Local Linux user manager only. Never starts/stops an existing desktop-managed node. */
export function configureRemoteAutostart(options: RemoteAutostartOptions): RemoteAutostartResult {
  if (options.action !== 'enable' && options.action !== 'disable') {
    throw new Error('Expected explicit autostart action: enable or disable');
  }
  if (os.platform() !== 'linux' || fs.readFileSync('/proc/1/comm', 'utf8').trim() !== 'systemd') {
    throw new Error('Autostart requires Linux with systemd as PID 1; use on-demand startup instead');
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  if (!path.isAbsolute(configHome)) throw new Error('XDG_CONFIG_HOME must be absolute');
  const directory = path.resolve(configHome, 'systemd', 'user');
  const unitPath = path.join(directory, REMOTE_AUTOSTART_UNIT);
  const previous = readManagedUnit(unitPath);
  if (options.action === 'disable') {
    if (previous === undefined) return { unitPath, enabled: false, unitChanged: false };
    checkInstallLink(unitPath);
    systemctl('disable', REMOTE_AUTOSTART_UNIT);
    if (readManagedUnit(unitPath) !== previous) throw new Error('Autostart unit changed concurrently');
    fs.unlinkSync(unitPath);
    systemctl('daemon-reload');
    return { unitPath, enabled: false, unitChanged: true };
  }

  const text = renderRemoteAutostartUnit(options);
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error('Autostart unit exceeds 64 KiB');
  checkInstallLink(unitPath);
  // Verify the user bus before creating even the config directory.
  systemctl('show', '--property=Version', '--value');
  const unitChanged = previous !== text;
  if (unitChanged) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    publishUnit(unitPath, text, previous);
  }
  try {
    systemctl('daemon-reload');
    systemctl('enable', REMOTE_AUTOSTART_UNIT);
  } catch (error) {
    if (unitChanged && readManagedUnit(unitPath) === text) {
      if (previous === undefined) fs.unlinkSync(unitPath);
      else publishUnit(unitPath, previous, text);
      systemctl('daemon-reload');
    }
    throw error;
  }
  return { unitPath, enabled: true, unitChanged };
}
