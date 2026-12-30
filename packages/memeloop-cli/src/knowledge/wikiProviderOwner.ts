import type { AuthorizeWikiProvider } from '@memeloop/tiddlywiki';
import type { ConversationModelHost } from 'memeloop/device-network';
import type { WikiHost } from './wikiManager.js';

/** Supplied by the owner, never by Wiki content or the requesting device. */
export interface WikiProviderOwner {
  isPaired(peerId: string): boolean;
  /** Look up the previously approved revision for this exact conversation and requester. */
  revisionFor(input: Parameters<ConversationModelHost['resolve']>[0]): string | undefined;
  authorize: AuthorizeWikiProvider;
}

export function createWikiProviderOwner(
  load: () => WikiHost | undefined | Promise<WikiHost | undefined>,
  owner: WikiProviderOwner,
  lifetime: AbortSignal,
): ConversationModelHost {
  const isPaired = (id: string) => !lifetime.aborted && Object.is(owner.isPaired(id), true);
  return {
    isPaired,
    async resolve(input) {
      const { remotePeerId } = input;
      const selection = Object.freeze({ ...input, signal: AbortSignal.any([lifetime, input.signal]) });
      selection.signal.throwIfAborted();
      if (!isPaired(remotePeerId)) throw new Error('Wiki provider unavailable');
      const revision = owner.revisionFor(selection);
      if (!revision) throw new Error('Wiki provider unavailable');
      const providers = (await load())?.providers;
      const current = () => isPaired(remotePeerId) && owner.revisionFor(selection) === revision;
      if (!providers || !current()) throw new Error('Wiki provider unavailable');
      return providers.resolve({ ...selection, revision }, async (descriptor, request) => {
        const grant = await owner.authorize(descriptor, request);
        if (!grant) return;
        return { ...grant, isCurrent: () => current() && grant.isCurrent() };
      });
    },
  };
}
