import { generateTaskConversationTitle } from 'memeloop';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SQLiteAgentStorage } from '../sqliteStorage.js';

it('persists independent names across reopen and canonical event sync, while same-text manual renames win', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'memeloop-short-name-'));
  const filename = join(directory, 'host.sqlite');
  let host = new SQLiteAgentStorage({ filename });
  const replica = new SQLiteAgentStorage({ filename: join(directory, 'replica.sqlite') });
  try {
    await host.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'metadata:create:child',
      conversationId: 'child',
      originNodeId: 'host',
      timestamp: 1,
      patch: { definitionId: 'definition', title: 'Task', executionPeerId: 'worker' },
    });
    const generator = vi.fn(async () => '{"title":"Describe the full task","shortName":"Astra"}');
    expect(await generateTaskConversationTitle({ storage: host, localNodeId: 'host', generateConversationTitle: generator }, 'child', 'Task')).toBe(true);
    expect(generator).toHaveBeenCalledTimes(1);
    host.close();
    host = new SQLiteAgentStorage({ filename });
    expect(await host.getConversationMeta('child')).toMatchObject({ title: 'Describe the full task', shortName: 'Astra' });
    const page = await host.getConversationEventPage('child', { limit: 100, direction: 'forward' });
    await replica.insertEventsIfAbsent(page.items);
    expect(await replica.getConversationMeta('child')).toMatchObject({ title: 'Describe the full task', shortName: 'Astra', executionPeerId: 'worker' });
    await replica.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'metadata:switch',
      conversationId: 'child',
      originNodeId: 'phone',
      timestamp: 3,
      patch: { executionPeerId: 'another-worker' },
    });
    expect(await replica.getConversationMeta('child')).toMatchObject({ executionPeerId: 'another-worker' });
    await host.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'metadata:manual',
      conversationId: 'child',
      originNodeId: 'host',
      timestamp: 2,
      patch: { title: 'Describe the full task' },
    });
    const generated = page.items.find(event => event.kind === 'metadataPatch' && event.patch.shortName);
    expect(
      await host.setConversationTitleIfUnchanged({
        conversationId: 'child',
        expectedTitle: 'Describe the full task',
        expectedTitleEventId: generated!.eventId,
        title: 'Overwritten',
        shortName: 'Wrong',
        originNodeId: 'host',
      }),
    ).toBe(false);
    expect(await host.getConversationMeta('child')).toMatchObject({ title: 'Describe the full task', shortName: 'Astra' });
  } finally {
    host.close();
    replica.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
