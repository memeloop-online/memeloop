import type { AddressSorter } from '@libp2p/interface';
import { loopbackAddressLast, publicAddressesFirst, reliableTransportsFirst } from '@libp2p/utils';

/** Retain successful addresses within a route class, never ahead of a direct route. */
export function preferredDialAddressSorter(
  isPreferred?: (address: string) => boolean,
  isPairedRelayAddress?: (address: string) => boolean,
): AddressSorter {
  const rank = (address: string): number => !address.includes('/p2p-circuit') ? 0 : isPairedRelayAddress?.(address) ? 1 : 2;
  return (a, b) => {
    const routeOrder = rank(a.multiaddr.toString()) - rank(b.multiaddr.toString());
    if (routeOrder !== 0) return routeOrder < 0 ? -1 : 1;
    const preferredA = isPreferred?.(a.multiaddr.toString()) ?? false;
    const preferredB = isPreferred?.(b.multiaddr.toString()) ?? false;
    if (preferredA !== preferredB) return preferredA ? -1 : 1;
    return loopbackAddressLast(a.multiaddr, b.multiaddr) ||
      publicAddressesFirst(a.multiaddr, b.multiaddr) ||
      (a.isCertified === b.isCertified ? 0 : a.isCertified ? -1 : 1) ||
      reliableTransportsFirst(a.multiaddr, b.multiaddr);
  };
}
