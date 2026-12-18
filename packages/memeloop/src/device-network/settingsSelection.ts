import { z } from 'zod';
import type { AgentModelConfig } from '../agent/types.js';
import type { ProviderAccountConfig } from '../llm/providerAccount.js';
import type { SettingsOffer } from './settingsTransfer.js';

// A shortcut identifies an existing shared route. Credentials and endpoint settings stay on its owner.
export const modelGroupSchema = z.object({
  providerId: z.string().min(1),
  name: z.string(),
  models: z.array(z.object({ modelId: z.string().min(1), name: z.string() })),
});
export type ModelGroup = z.infer<typeof modelGroupSchema>;

export function modelGroups(accounts: readonly ProviderAccountConfig[]): ModelGroup[] {
  return accounts.filter(account => account.enabled !== false && account.models.length).map(({ providerId, catalogProvider, models }) => {
    const names = new Map(catalogProvider?.models.map(model => [model.id, model.name]));
    return {
      providerId,
      name: catalogProvider?.name || providerId,
      models: models.map(({ modelId, wireModelId }) => ({ modelId, name: names.get(modelId) || names.get(wireModelId) || wireModelId })),
    };
  });
}

export const modelChoiceKey = (providerId: string, modelId: string) => JSON.stringify([providerId, modelId]);
export type ModelShortcuts = Record<string, string[]>;

export function addModelShortcuts(previous: ModelShortcuts, peerId: string, catalog: ModelGroup[]): ModelShortcuts {
  const keys = new Set(previous[peerId]);
  for (const group of catalog) for (const model of group.models) keys.add(modelChoiceKey(group.providerId, model.modelId));
  return { ...previous, [peerId]: [...keys] };
}

/** Only reorder routes currently offered by the executor, including after revocation or a rename. */
export function prioritizeModels<T>(items: T[], shortcuts: ModelShortcuts | undefined, selection: (item: T) => AgentModelConfig): T[] {
  if (!shortcuts) return items;
  const byOwner = new Map(Object.entries(shortcuts).map(([peer, keys]) => [peer, new Set(keys)]));
  const first: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    const { ownerPeerId, providerId, modelId } = selection(item);
    const preferred = ownerPeerId && byOwner.get(ownerPeerId)?.has(modelChoiceKey(providerId, modelId));
    (preferred ? first : rest).push(item);
  }
  return first.concat(rest);
}

export interface SettingsItem {
  id: string;
  title: string;
  detail: string;
}
export interface SettingsGroup {
  id: string;
  title: string;
  items: SettingsItem[];
}
export type SettingsListEntry = SettingsItem | (Omit<SettingsGroup, 'items'> & { ids: string[]; collapsed: boolean });

export function settingsGroups(offer: SettingsOffer, fields: SettingsItem[], purposeLabel: string): SettingsGroup[] {
  const groups: SettingsGroup[] = fields.length ? [{ id: 'fields', title: purposeLabel, items: fields }] : [];
  if (offer.kind !== 'models') return groups;
  for (const { providerId, name, models } of offer.catalog ?? []) {
    const title = name && name !== providerId ? `${name} · ${providerId}` : providerId;
    groups.push({
      id: `provider:${providerId}`,
      title,
      items: models.map(({ modelId, name }) => ({
        id: modelChoiceKey(providerId, modelId),
        title: name || modelId,
        detail: name === modelId ? '' : modelId,
      })),
    });
  }
  return groups;
}

export function settingsKeys(offer: SettingsOffer): string[] {
  const keys = Object.keys(offer.choices);
  if (offer.kind === 'models') {
    for (const { providerId, models } of offer.catalog ?? []) {
      for (const model of models) keys.push(modelChoiceKey(providerId, model.modelId));
    }
  }
  return keys;
}

export function settingsList(groups: SettingsGroup[], query: string, collapsed: ReadonlySet<string>) {
  const terms = query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  const entries: SettingsListEntry[] = [];
  const matches: string[] = [];
  for (const group of groups) {
    const items = terms.length
      ? group.items.filter(item => {
        const text = `${group.title} ${item.title} ${item.detail}`.toLowerCase();
        return terms.every(term => text.includes(term));
      })
      : group.items;
    if (!items.length) continue;
    const ids = items.map(item => item.id);
    for (const id of ids) matches.push(id);
    const folded = collapsed.has(group.id);
    if (group.title) entries.push({ id: group.id, title: group.title, ids, collapsed: folded });
    if (!folded) entries.push(...items);
  }
  return { entries, matches };
}

export function checkState(ids: readonly string[], selected: ReadonlySet<string>) {
  const count = ids.reduce((sum, id) => sum + Number(selected.has(id)), 0);
  return count === 0 ? 'unchecked' : count === ids.length ? 'checked' : 'indeterminate';
}

export function toggleSettings(selected: ReadonlySet<string>, ids: readonly string[]) {
  const next = new Set(selected);
  const clear = ids.every(id => selected.has(id));
  for (const id of ids) {
    if (clear) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function initialSelection(offer: SettingsOffer) {
  const selected = new Set(settingsKeys(offer));
  return { query: '', selected, total: selected.size, collapsed: new Set<string>() };
}

type SelectionAction = { search: string } | { fold: string } | { toggle: readonly string[] };
export function settingsSelection(state: ReturnType<typeof initialSelection>, action: SelectionAction) {
  if ('search' in action) return { ...state, query: action.search, collapsed: new Set<string>() };
  if ('fold' in action) return { ...state, collapsed: toggleSettings(state.collapsed, [action.fold]) };
  return { ...state, selected: toggleSettings(state.selected, action.toggle) };
}
