import type { AgentDefinition, LoopScriptCapabilities, WorkflowComposerAction, WorkflowSendMode, WorkflowSetting, WorkflowSettings } from './types.js';

/** Portable validation shared by static workflows, admitted scripts and wire declarations. */
function record(value: unknown, keys?: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Reflect.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return false;
  return Reflect.ownKeys(value).every(key => {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    return typeof key === 'string' && (!keys || keys.includes(key)) &&
      descriptor?.enumerable === true && 'value' in descriptor;
  });
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function list<T>(value: unknown, valid: (item: unknown) => item is T): value is T[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false;
  if (Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let index = 0; index < value.length; index++) {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !('value' in descriptor) || !valid(descriptor.value)) return false;
  }
  return true;
}

function distinct<T extends { id: string }>(value: unknown, valid: (item: unknown) => item is T): value is T[] {
  return list(value, valid) && new Set(value.map(item => item.id)).size === value.length;
}

function option(value: unknown): value is { id: string; label: string } {
  return record(value, ['id', 'label']) && text(value.id) && text(value.label);
}

export function isWorkflowSendMode(value: unknown): value is WorkflowSendMode {
  return record(value, ['id', 'label', 'description', 'whenIdle', 'delivery', 'beforeSend']) &&
    text(value.id) && value.id === value.id.trim() && value.id.length <= 512 &&
    Array.from(value.id).every(character => character >= ' ' && character !== '\u007F') &&
    text(value.label) &&
    (!('description' in value) || typeof value.description === 'string') &&
    (!('whenIdle' in value) || value.whenIdle === 'send' || value.whenIdle === 'distinct') &&
    (!('delivery' in value) || value.delivery === 'supplement' || value.delivery === 'queue' || value.delivery === 'interrupt') &&
    (!('beforeSend' in value) || value.beforeSend === 'compact');
}

export function isWorkflowSendModes(value: unknown): value is WorkflowSendMode[] {
  return distinct(value, isWorkflowSendMode);
}

function setting(value: unknown): value is WorkflowSetting {
  if (!record(value, ['type', 'label', 'default', 'options', 'format', 'requires']) || !text(value.label)) return false;
  if ('requires' in value && !text(value.requires)) return false;
  if ('format' in value && (value.format !== 'percent' || value.type !== 'number')) return false;
  if (value.type === 'number') return !('options' in value) && (!('default' in value) || Number.isFinite(value.default));
  if (value.type === 'boolean') return !('options' in value) && (!('default' in value) || typeof value.default === 'boolean');
  if (value.type !== 'select' && value.type !== 'model') return false;
  if ('default' in value && !text(value.default)) return false;
  return !('options' in value) || (distinct(value.options, option) &&
    (!('default' in value) || value.options.some(item => item.id === value.default)));
}

/** Drop stale or mistyped host preferences when a profile switches workflows. */
export function resolveWorkflowSettings(capabilities: LoopScriptCapabilities, values?: WorkflowSettings, overrides?: WorkflowSettings): WorkflowSettings {
  const result: Record<string, string | boolean | number> = {};
  for (const [key, declaration] of Object.entries(capabilities.settings ?? {})) {
    // A portable Persona may opt out but cannot enable or redirect a device-local resource.
    const override = declaration.requires && overrides?.[key] !== false ? undefined : overrides?.[key];
    const selected = [override, values?.[key]].find(value =>
      declaration.type === 'number'
        ? typeof value === 'number' && Number.isFinite(value) && (declaration.format !== 'percent' || (value > 0 && value <= 1))
        : declaration.type === 'boolean'
        ? typeof value === 'boolean'
        : text(value) && (!declaration.options || declaration.options.some(option => option.id === value))
    ) ?? declaration.default;
    if (selected !== undefined) result[key] = selected;
  }
  const modes = capabilities.sendModes;
  if (modes?.length) {
    result.defaultSendMode = modes.find(mode => mode.id === overrides?.defaultSendMode)?.id ??
      modes.find(mode => mode.id === values?.defaultSendMode)?.id ??
      modes.find(mode => mode.id === result.defaultSendMode)?.id ?? modes[0].id;
  }
  return Object.freeze(result);
}

/** A resumed turn uses its admitted settings, not a newly edited Persona or device preferences. */
export async function workflowRunSettings(
  capabilities: LoopScriptCapabilities,
  profile?: AgentDefinition,
  getPreferences?: (profile: AgentDefinition) => WorkflowSettings | Promise<WorkflowSettings>,
  admitted?: WorkflowSettings,
): Promise<WorkflowSettings> {
  if (admitted || !profile) return resolveWorkflowSettings(capabilities, admitted);
  return resolveWorkflowSettings(capabilities, await getPreferences?.(profile), profile.contributions?.settings);
}

function goalPolicy(value: unknown): boolean {
  const delays = ['continuationDelayMs', 'retryDelayMs', 'maxRetryDelayMs'];
  return record(value, ['systemPrompt', 'continuationMessage', ...delays]) &&
    (!('systemPrompt' in value) || text(value.systemPrompt)) &&
    (!('continuationMessage' in value) || text(value.continuationMessage)) &&
    delays.every(key => {
      const delay = value[key];
      return !(key in value) || (typeof delay === 'number' && Number.isSafeInteger(delay) &&
        delay >= (key === 'continuationDelayMs' ? 0 : 1) && delay <= 2_147_483_647);
    });
}

function composerAction(value: unknown): value is WorkflowComposerAction {
  return record(value, ['id', 'kind', 'label', 'fieldLabel', 'description', 'handler', 'translations']) &&
    (!('translations' in value) ||
      (record(value.translations) && Object.values(value.translations).every(item => record(item, ['label', 'fieldLabel', 'description']) && Object.values(item).every(text)))) &&
    text(value.id) && value.kind === 'text' && text(value.label) &&
    (!('fieldLabel' in value) || typeof value.fieldLabel === 'string') &&
    (!('description' in value) || typeof value.description === 'string') &&
    (!('handler' in value) || value.handler === 'goal');
}

export function isLoopScriptCapabilities(value: unknown): value is LoopScriptCapabilities {
  try {
    return record(value, ['goal', 'inbox', 'composerActions', 'sendModes', 'settings', 'goalPolicy', 'defaultTools', 'promptTemplate', 'replyFormats', 'toolDisclosure']) &&
      (!('replyFormats' in value) || (record(value.replyFormats) && Object.entries(value.replyFormats).every(([key, prompt]) => text(key) && text(prompt)))) &&
      (!('toolDisclosure' in value) || value.toolDisclosure === 'native' || value.toolDisclosure === 'script') &&
      (!('promptTemplate' in value) ||
        (list(value.promptTemplate, text) && value.promptTemplate.includes('persona') &&
          value.promptTemplate.every(part => part === 'persona' || part === 'toolGuides' || /^persona:[a-zA-Z][\w.-]{0,127}$/u.test(part)) &&
          new Set(value.promptTemplate).size === value.promptTemplate.length)) &&
      (!('inbox' in value) || typeof value.inbox === 'boolean') &&
      (!('goal' in value) || typeof value.goal === 'boolean') &&
      (!('goalPolicy' in value) || (value.goal === true && goalPolicy(value.goalPolicy))) &&
      (!('defaultTools' in value) || (list(value.defaultTools, text) && new Set(value.defaultTools).size === value.defaultTools.length)) &&
      (!('sendModes' in value) || isWorkflowSendModes(value.sendModes)) &&
      (!('settings' in value) ||
        (record(value.settings) &&
          Object.entries(value.settings).every(([key, item]) => text(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype' && setting(item)))) &&
      (!('composerActions' in value) || (distinct(value.composerActions, composerAction) &&
        value.composerActions.every(action => action.handler !== 'goal' || value.goal === true)));
  } catch {
    return false;
  }
}

/** Freeze a detached declaration; scripts retain ownership of their own exports. */
export function snapshotWorkflowCapabilities(value: unknown): LoopScriptCapabilities {
  if (!isLoopScriptCapabilities(value)) throw new TypeError('Invalid agent workflow capabilities.');
  const freezeItems = <T extends object>(items: readonly T[]) => Object.freeze(items.map(item => Object.freeze({ ...item })));
  return Object.freeze({
    ...value,
    ...(value.promptTemplate && { promptTemplate: Object.freeze([...value.promptTemplate]) }),
    ...(value.replyFormats && { replyFormats: Object.freeze({ ...value.replyFormats }) }),
    ...(value.goalPolicy && { goalPolicy: Object.freeze({ ...value.goalPolicy }) }),
    ...(value.defaultTools && { defaultTools: Object.freeze([...value.defaultTools]) }),
    ...(value.sendModes && { sendModes: freezeItems(value.sendModes) }),
    ...(value.composerActions && {
      composerActions: freezeItems(value.composerActions.map(action =>
        action.translations
          ? {
            ...action,
            translations: Object.freeze(Object.fromEntries(Object.entries(action.translations).map(([locale, copy]) => [locale, Object.freeze({ ...copy })]))),
          }
          : action
      )),
    }),
    ...(value.settings && {
      settings: Object.freeze(Object.fromEntries(
        Object.entries(value.settings).map(([key, item]) => [
          key,
          Object.freeze({ ...item, ...(item.options && { options: freezeItems(item.options) }) }),
        ]),
      )),
    }),
  });
}
