import { type AgentModelConfig, assertAgentModelConfig, type ModelAssignments } from '../agent/types.js';
import { defaultWorkflowCapabilities } from '../loopAPI/agent-tool-loop/defaultWorkflow.js';
import type { WorkflowSettings } from '../loopAPI/types.js';
import { resolveWorkflowSettings } from '../loopAPI/workflowCapabilities.js';
import { modelChoiceKey, type ModelGroup, modelGroupSchema } from './settingsSelection.js';

export const sharedWorkflowId = 'builtin:agent-tool-loop/default';
export type SettingsOffer =
  | { kind: 'models'; choices: Pick<ModelAssignments, 'default' | 'free'>; catalog?: ModelGroup[] }
  | { kind: 'workflow'; choices: WorkflowSettings };

/** Each receiver binds model references to the authenticated sender. */
export function modelSettingsOffer(assignments: ModelAssignments, localPeerId: string, catalog?: ModelGroup[]): Extract<SettingsOffer, { kind: 'models' }> {
  const choices: Pick<ModelAssignments, 'default' | 'free'> = {};
  for (const purpose of ['default', 'free'] as const) {
    const selection = assignments[purpose];
    if (!selection || (selection.ownerPeerId && selection.ownerPeerId !== localPeerId)) continue;
    const { providerId, modelId, parameters } = selection;
    choices[purpose] = { providerId, modelId, ...(parameters && { parameters }) };
  }
  return { kind: 'models', choices, ...(catalog?.length && { catalog }) };
}

export function workflowSettingsOffer(values?: WorkflowSettings): Extract<SettingsOffer, { kind: 'workflow' }> {
  const settings = resolveWorkflowSettings(defaultWorkflowCapabilities, values);
  const choices = Object.fromEntries(
    Object.entries(settings).filter(([key]) => {
      const field = defaultWorkflowCapabilities.settings?.[key];
      return field && !field.requires && (typeof settings[key] !== 'string' || field.options?.some(option => option.id === settings[key]));
    }),
  );
  return { kind: 'workflow', choices };
}

export function readSettingsOffer(value: unknown, peerId?: string): SettingsOffer {
  if (
    !value || typeof value !== 'object' || !('kind' in value) || !('choices' in value) ||
    !value.choices || typeof value.choices !== 'object' || Array.isArray(value.choices)
  ) throw new Error('invalid_settings_offer');
  if (value.kind === 'workflow') {
    const allowed = workflowSettingsOffer(value.choices as WorkflowSettings);
    const choices: Record<string, string | number | boolean> = {};
    for (const [key, setting] of Object.entries(value.choices)) {
      if (!Object.hasOwn(allowed.choices, key) || allowed.choices[key] !== setting) throw new Error('invalid_workflow_setting');
      choices[key] = allowed.choices[key];
    }
    return { kind: 'workflow', choices };
  }
  if (value.kind !== 'models') throw new Error('invalid_settings_offer');
  const choices: Partial<Record<'default' | 'free', AgentModelConfig>> = {};
  for (const [key, selection] of Object.entries(value.choices)) {
    if (key !== 'default' && key !== 'free') throw new Error('invalid_model_purpose');
    assertAgentModelConfig(selection);
    const { providerId, modelId, parameters } = selection;
    choices[key] = { providerId, modelId, ...(parameters && { parameters }), ...(peerId && { ownerPeerId: peerId }) };
  }
  const catalog = 'catalog' in value ? modelGroupSchema.array().parse(value.catalog) : [];
  return { kind: 'models', choices, ...(catalog.length && { catalog }) };
}

export const settingsOfferMethod = {
  method: 'memeloop.devices.offerSettings',
  assertParameters(value: unknown) {
    readSettingsOffer(value);
  },
};

export interface PendingSettings {
  peerId: string;
  offer: SettingsOffer;
}

/** Keep the latest offer per category and peer until the recipient makes a choice. */
export class SettingsInbox {
  private items: PendingSettings[] = [];
  private readonly listeners = new Set<() => void>();
  snapshot = () => this.items;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  receive(peerId: string, value: unknown) {
    const offer = readSettingsOffer(value, peerId);
    this.replace(peerId, offer.kind, offer);
    return { received: true };
  }
  replace(peerId: string, kind?: SettingsOffer['kind'], offer?: SettingsOffer) {
    this.items = this.items.filter(item => item.peerId !== peerId || (kind && item.offer.kind !== kind));
    if (offer) this.items.push({ peerId, offer });
    for (const notify of this.listeners) notify();
  }
}

export function selectedSettings(offer: SettingsOffer, selected: Iterable<string>): SettingsOffer {
  const ids = new Set(selected);
  const pick = <T>(values: Record<string, T>) => Object.fromEntries(Object.entries(values).filter(([key]) => ids.has(key)));
  if (offer.kind === 'workflow') return { kind: 'workflow', choices: pick(offer.choices) };
  const catalog = offer.catalog?.map(({ providerId, name, models }) => ({
    providerId,
    name,
    models: models.filter(model => ids.has(modelChoiceKey(providerId, model.modelId))),
  })).filter(group => group.models.length);
  return { kind: 'models', choices: pick(offer.choices), ...(catalog?.length && { catalog }) };
}

/** Display the exact choices being applied, including model overrides. The host supplies localized option names. */
export function settingsPreviewRows(offer: SettingsOffer, current: SettingsOffer | undefined, optionLabel: (id: string) => string) {
  const describe = (value: AgentModelConfig | WorkflowSettings[string] | undefined): string => {
    if (value === undefined) return '—';
    if (typeof value === 'number') return `${Math.round(value * 100)}%`;
    if (typeof value !== 'object') return optionLabel(String(value));
    const parameters = Object.entries(value.parameters ?? {}).map(([name, setting]) => name === 'reasoningEffort' ? String(setting) : `${name}: ${String(setting)}`);
    return [value.modelId, value.providerId, ...parameters].join(' · ');
  };
  const entries = (settings: SettingsOffer) => settings.kind === 'models' ? Object.entries(settings.choices) : Object.entries(settings.choices);
  const previous = new Map<string, AgentModelConfig | WorkflowSettings[string]>(current ? entries(current) : []);
  return entries(offer).map(([key, value]) => ({
    key,
    text: current ? `${describe(previous.get(key))} → ${describe(value)}` : describe(value),
  }));
}
