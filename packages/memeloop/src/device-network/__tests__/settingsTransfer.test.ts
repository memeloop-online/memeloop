import { describe, expect, it } from 'vitest';
import { addModelShortcuts, checkState, initialSelection, modelGroups, prioritizeModels, settingsGroups, settingsList, settingsSelection } from '../settingsSelection.js';
import { modelSettingsOffer, readSettingsOffer, selectedSettings, SettingsInbox, settingsPreviewRows, workflowSettingsOffer } from '../settingsTransfer.js';

describe('paired settings', () => {
  it('filters and selects within 10,000 models without overwriting hidden choices or unrelated assignments', () => {
    const accounts = ['first', 'second'].map(providerId => ({
      providerId,
      providerType: 'openai',
      secretRef: 'private-credential',
      baseUrl: 'https://private',
      models: Array.from({ length: 5000 }, (_, i) => ({ modelId: `route:${i}`, wireModelId: `Model ${i}`, apiMode: 'responses' as const })),
    }));
    const offer = modelSettingsOffer({ default: { modelId: 'route:1', providerId: 'first' } }, 'phone', modelGroups(accounts));
    expect(JSON.stringify(offer)).not.toContain('private');
    const groups = settingsGroups(offer, [{ id: 'default', title: 'Default', detail: 'Model 1' }], 'Assignments');
    let state = initialSelection(offer);
    expect(state.total).toBe(10001);
    state = settingsSelection(state, { fold: 'provider:first' });
    expect(settingsList(groups, '', state.collapsed).entries).toHaveLength(5004);
    state = settingsSelection(state, { search: 'FIRST route:4999' });
    const { matches } = settingsList(groups, state.query, state.collapsed);
    expect(matches).toHaveLength(1);
    state = settingsSelection(state, { toggle: matches });
    expect(checkState(settingsList(groups, 'first', state.collapsed).matches, state.selected)).toBe('indeterminate');
    expect(state.selected.size).toBe(10000);
    const subset = selectedSettings(offer, matches);
    const received = readSettingsOffer(subset, 'phone');
    if (received.kind !== 'models') throw Error('Expected model settings');
    expect(received.choices).toEqual({});
    expect(received.catalog).toEqual([{ name: 'first', providerId: 'first', models: [{ name: 'Model 4999', modelId: 'route:4999' }] }]);
    const saved = addModelShortcuts({}, 'phone', received.catalog!);
    const options = ['other', 'phone'].map(ownerPeerId => ({ ownerPeerId, providerId: 'first', modelId: 'route:4999' }));
    expect(prioritizeModels(options, saved, item => item)).toEqual([options[1], options[0]]);
    expect(prioritizeModels(options.slice(0, 1), saved, item => item)).toEqual([options[0]]);
  });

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
