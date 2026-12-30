import type { Device, LocalDeviceIdentity } from 'memeloop/device-network/portable';
import { strictPeerBoundMultiaddrs } from './networkAddresses.js';

/** DNS-SD may advertise identities, but must never supply arbitrary dial URLs. */
export function isPrivateLanIPv4(address: string): boolean {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/u.test(address)) return false;
  const [a, b, c, d] = address.split('.').map(Number);
  if ([a, b, c, d].some(value => value > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export function lanWebSocketAddresses(peerId: string, addresses: readonly string[]): string[] {
  if (addresses.length === 0 || addresses.length > 8) throw new Error('invalid_lan_addresses');
  const validated = strictPeerBoundMultiaddrs(peerId, addresses);
  for (const address of validated) {
    const match = /^\/ip4\/([^/]+)\/tcp\/(\d+)\/ws\/p2p\/[^/]+$/u.exec(address);
    if (!match || !isPrivateLanIPv4(match[1]) || Number(match[2]) < 1 || Number(match[2]) > 65535) throw new Error('invalid_lan_address');
  }
  return validated;
}

/** Keep the prefix bounded without splitting a surrogate pair before URI encoding. */
export function lanDisplayName(name: string): string {
  return /^.{0,80}/su.exec(name)![0];
}

/** Standard Identify agentVersion carries only public display metadata, never trust. */
export function deviceAgentVersion(identity: LocalDeviceIdentity): string {
  return 'memeloop/1/' + identity.platform + '/' + encodeURIComponent(lanDisplayName(identity.deviceName));
}

export function parseDeviceAgentVersion(value?: string): Pick<Device, 'displayName' | 'platform'> | undefined {
  if (!value || value.length > 1024) return undefined;
  const match = /^memeloop\/1\/(desktop|mobile|cli|cloud)\/(.+)$/u.exec(value);
  if (!match) return undefined;
  try {
    // Strip untrusted display control characters received over Identify.
    // eslint-disable-next-line no-control-regex
    const displayName = lanDisplayName(decodeURIComponent(match[2]).replace(/[\u0000-\u001f\u007f]/gu, '')).trim();
    if (!displayName) return undefined;
    return { displayName, platform: match[1] as Device['platform'] };
  } catch {
    return undefined;
  }
}
