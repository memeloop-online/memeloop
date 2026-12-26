import type { PromptConcatHooks } from '../../tools/types.js';

export type PromptModifier = (hooks: PromptConcatHooks) => void;

/** Bind a prompt modifier to the corresponding key in toolPolicy.options. */
export function defineModifier(
  modifierId: string,
  modifier: PromptModifier,
): { modifierId: string; modifier: PromptModifier } {
  return { modifierId, modifier };
}
