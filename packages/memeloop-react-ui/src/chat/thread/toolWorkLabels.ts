import type { ToolEntry } from './workDisclosureModel.js';

export interface ToolWorkLabels {
  viewParentCall: string;
  toolScript: string;
  directToolCalls: (count: number) => string;
  loadedToolCalls: (count: number) => string;
  toolHistoryWindow: string;
  toolHistoryFailed: string;
}

export const defaultToolWorkLabels: ToolWorkLabels = {
  viewParentCall: 'View parent call',
  toolScript: 'Run tool script',
  directToolCalls: count => String(count) + ' direct calls',
  loadedToolCalls: count => String(count) + ' loaded direct calls',
  toolHistoryWindow: 'Browse earlier or later calls in this conversation.',
  toolHistoryFailed: 'Could not load call history. Try again.',
};

export function toolCardTitle(entry: ToolEntry, labels: ToolWorkLabels, fallback: string): string {
  if (entry.unloadedCallId) return labels.viewParentCall;
  // Existing threads can contain the former gateway name. Display only; it is not a callable alias.
  return entry.name === 'run-tool-script' || entry.name === 'runToolScript' || entry.name === 'script' ? labels.toolScript : entry.name ?? fallback;
}
