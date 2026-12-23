---
title: Pull a Wiki from a paired device
---

After committing a note on Desktop, pull it into an existing Android copy of that Wiki over the device network. The two devices can be on separate networks if a direct or relayed route is available. This requires Desktop support for Wiki Git and an Android build with the native fast-forward module.

## On the two devices

1. Pair the phone and Desktop. Open a standalone folder Wiki on Desktop. Commit the changes you want to share.
2. On Desktop, open **Device network → Device details → Wiki Git read-only access** for the phone. Search for the Wiki and grant access. The grant takes effect immediately and covers committed history, including content that may have been deleted later.
3. On Android, save and close the Wiki previously imported from that device, then open **Workspace sync → Pull from paired device**. Android sends its current commit ID. Desktop returns an incremental bundle, or just a status when the commits already match. A successful pull has its own timestamp, separate from two-way sync.
4. Check the result on the phone. If it has uncommitted edits or both copies have their own commits, use regular sync to handle merging. Use the existing two-way sync to upload phone edits.

The action applies to standalone primary Wikis with a source device and workspace binding. If the phone also has a sync server, it must be a single TidGi source for the same workspace. Use regular sync for multiple servers, standard Git hosts or repositories containing sub-Wikis. You can revoke access at any time. Stopping the device service clears the grants. Previously downloaded copies remain with their recipients.

## Transport and permissions

`@memeloop/libp2p` tries direct routes for `/memeloop/wiki-git/1.0.0` first, followed by paired private relays and finally an available cloud relay. Later requests can upgrade to a better connection. In-flight transfers stay on the original connection. Relaying, signing in to a cloud account and sharing a model do not confer repository access. Desktop checks the local pairing identity and workspace grant on each request and resolves the repository path locally.

The protocol exposes Git `upload-pack` reads and incremental `fetch-bundle` reads. Desktop serves committed objects. Within the workspace sync queue, Android rechecks the branch, commit, working tree and applicable origin URL before allowing a fast-forward. After an interruption, pull again from the current local commit. Each response is limited to 256 MiB and 120 seconds. For larger transfers, use regular sync.
