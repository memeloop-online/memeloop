export const reasoningEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AgentReasoningEffort = typeof reasoningEfforts[number];

export function isReasoningEffort(value: unknown): value is AgentReasoningEffort {
  return reasoningEfforts.some(effort => effort === value);
}
