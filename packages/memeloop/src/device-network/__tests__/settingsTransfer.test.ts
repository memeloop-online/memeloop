import { describe, expect, it } from 'vitest';
import { modelSettingsOffer, readSettingsOffer, selectedSettings, SettingsInbox, settingsPreviewRows, workflowSettingsOffer } from '../settingsTransfer.js';

describe('paired settings', () => {
  it('binds the chosen models to the sender and keeps other providers private', () => {
    const model = { providerId: 'openai', modelId: 'astra', parameters: { reasoningEffort: 'max' as const } };
    const offer = modelSettingsOffer({ default: model, free: { ...model, ownerPeerId: 'third' } }, 'sender');
    const inbox = new SettingsInbox();
    inbox.receive('sender', offer);
    inbox.receive('sender', offer);
    expect(inbox.snapshot()).toEqual([{ peerId: 'sender', offer: { kind: 'models', choices: { default: { ...model, ownerPeerId: 'sender' } } } }]);
    expect(() => readSettingsOffer({ kind: 'models', choices: { default: { ...model, apiKey: 'private' } } }, 'sender')).toThrow();
    inbox.replace('sender');
    expect(inbox.snapshot()).toEqual([]);
  });

  it('transfers selected portable workflow fields and excludes local knowledge paths', () => {
    const offer = workflowSettingsOffer({ knowledgeWorkspaceId: 'private', threshold: 0.75, defaultSendMode: 'queue' });
    expect(offer.choices).not.toHaveProperty('knowledgeWorkspaceId');
    expect(readSettingsOffer(selectedSettings(offer, ['threshold']), 'desktop').choices).toEqual({ threshold: 0.75 });
    expect(settingsPreviewRows(selectedSettings(offer, ['threshold']), workflowSettingsOffer(), id => id)).toEqual([{ key: 'threshold', text: '85% → 75%' }]);
    expect(() => readSettingsOffer({ kind: 'workflow', choices: { threshold: 20 } }, 'desktop')).toThrow();
  });
});
