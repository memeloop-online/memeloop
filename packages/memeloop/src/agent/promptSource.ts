import { assertToolPolicy } from '../loopAPI/persona.js';
import type { PromptSource, ToolPolicy } from '../promptUtilities/types.js';
import { upgradeToolExclusions } from './storedToolExclusions.js';

/** A conversation may narrow host policy. A synced selection never grants tools or changes approval rules. */
export function effectiveToolPolicy(
  base?: ToolPolicy,
  local?: ToolPolicy,
  selection?: string[],
  unavailable: readonly string[] = [],
): ToolPolicy | undefined {
  if (selection !== undefined) assertToolPolicy({ disabledTools: selection });
  if (!base && !local && !selection && !unavailable.length) return;
  const disabled = new Set([...upgradeToolExclusions([...base?.disabledTools ?? [], ...local?.disabledTools ?? [], ...selection ?? []]), ...unavailable]);
  const selected = local?.allowedTools ?? base?.allowedTools;
  const granted = base?.allowedTools && new Set(base.allowedTools);
  const options = Object.fromEntries(Object.entries(local?.options ?? {}).map(([id, settings]) => {
    const initial = base?.options && Object.hasOwn(base.options, id) ? base.options[id] : undefined;
    const values = { ...initial, ...settings };
    // Approval is an executor binding, not a conversation preference.
    if (initial && Object.hasOwn(initial, 'approval')) values.approval = initial.approval;
    else delete values.approval;
    return [id, values];
  }));
  return {
    ...(selected && { allowedTools: selected.filter(id => !disabled.has(id) && (!granted || granted.has(id))) }),
    ...((disabled.size || selection || local?.disabledTools || base?.disabledTools) && { disabledTools: [...disabled] }),
    ...((base?.options || local?.options) && { options: { ...base?.options, ...options } }),
  };
}

/** Overlay only editable fields. A supplied tree replaces its slot, including an intentionally empty tree. */
export function resolvePromptSource(
  base: PromptSource,
  edit?: PromptSource,
  selection?: string[],
  unavailable?: readonly string[],
): PromptSource {
  const initial = base.contributions;
  const local = edit?.contributions;
  const toolPolicy = effectiveToolPolicy(base.toolPolicy, edit?.toolPolicy, selection, unavailable);
  return {
    ...((initial || local) && {
      contributions: {
        ...initial,
        ...(local?.prompts !== undefined && { prompts: local.prompts }),
        ...(local?.settings && { settings: { ...initial?.settings, ...local.settings } }),
        ...(local?.promptTrees && { promptTrees: { ...initial?.promptTrees, ...local.promptTrees } }),
      },
    }),
    ...((base.workflowInputs || edit?.workflowInputs) && { workflowInputs: { ...base.workflowInputs, ...edit?.workflowInputs } }),
    ...(toolPolicy && { toolPolicy }),
  };
}
