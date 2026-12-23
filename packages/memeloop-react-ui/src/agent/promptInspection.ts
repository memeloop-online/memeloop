import type { PromptPreviewAuditEntrySource, PromptPreviewAuditEntrySummary, PromptPreviewController, PromptPreviewPreparedExecution } from 'memeloop';

export interface PromptExecutionInspectorLabels {
  tree: string;
  flat: string;
  request: string;
  back: string;
  earlier: string;
  later: string;
  loading: string;
  error: string;
  empty: string;
  editSource: string;
  source: (source: PromptPreviewAuditEntrySource) => string;
  role: (role: string) => string;
}

export const defaultPromptExecutionInspectorLabels: PromptExecutionInspectorLabels = {
  tree: 'Tree',
  flat: 'Messages',
  request: 'Model request',
  back: 'Back',
  earlier: 'Previous',
  later: 'Next',
  loading: 'Loading…',
  error: 'Could not load this content. Try again.',
  empty: 'No messages',
  editSource: 'Edit source',
  source: source =>
    ({
      prompt: 'Instructions',
      system: 'System',
      tool: 'Tools',
      'conversation-message': 'Conversation',
      'context-compaction-summary': 'Conversation summary',
      'preview-input': 'Current message',
    })[source],
  role: role => role,
};

export interface PromptExecutionInspectorProps {
  audit: PromptPreviewPreparedExecution;
  controller: Pick<PromptPreviewController, 'getAuditPage' | 'getAuditDetail'>;
  labels?: Partial<PromptExecutionInspectorLabels>;
  view?: 'tree' | 'flat';
  onViewChange?: (view: 'tree' | 'flat') => void;
  onFieldSelect?: (paths: string[]) => void;
}

/** A user-role template node is reference data, not a message written by the viewer. */
export function promptEntryLabel(entry: PromptPreviewAuditEntrySummary, labels: PromptExecutionInspectorLabels): string {
  const source = labels.source(entry.source);
  if (entry.source === 'prompt' && entry.role === 'user') {
    const caption = entry.promptPath?.at(-1)?.caption;
    return caption ? `${source} · ${caption}` : source;
  }
  return `${labels.role(entry.role)} · ${source}`;
}

export interface PromptInspectionNode {
  key: string;
  caption?: string;
  source?: PromptPreviewAuditEntrySource;
  entry?: PromptPreviewAuditEntrySummary;
  fieldPaths?: string[];
  gap?: { first: number; last: number };
  children: PromptInspectionNode[];
}

/** Group only adjacent entries so traversing the tree preserves request order. */
export function buildPromptInspectionTree(entries: readonly PromptPreviewAuditEntrySummary[]): PromptInspectionNode[] {
  const roots: PromptInspectionNode[] = [];
  let previousIndex = (entries[0]?.entryIndex ?? 0) - 1;
  for (const entry of entries) {
    if (entry.entryIndex > previousIndex + 1) {
      roots.push({ key: `gap-${previousIndex + 1}`, gap: { first: previousIndex + 2, last: entry.entryIndex }, children: [] });
    }
    previousIndex = entry.entryIndex;
    let root = roots.at(-1);
    if (!root || root.source !== entry.source) {
      root = { key: `source-${entry.entryIndex}`, source: entry.source, children: [] };
      roots.push(root);
    }
    let children = root.children;
    for (const [depth, part] of (entry.promptPath ?? []).entries()) {
      const key = `${depth}:${part.id}`;
      let branch = children.at(-1);
      if (!branch || branch.key !== key || branch.entry) {
        branch = { key, caption: part.caption ?? part.id, fieldPaths: part.fieldPaths, children: [] };
        children.push(branch);
      }
      children = branch.children;
    }
    children.push({ key: entry.entryId, entry, children: [] });
    // Inline text belongs to this one message. Only the emitting path is
    // shared with later entries; siblings never become each other's parents.
    if (entry.inlineSources) {
      const levels = [children];
      for (const [index, part] of entry.inlineSources.entries()) {
        const branch: PromptInspectionNode = {
          key: `inline-${entry.entryIndex}-${index}`,
          caption: part.caption || part.id,
          fieldPaths: part.fieldPaths,
          children: [],
        };
        levels[part.depth - 1].push(branch);
        levels[part.depth] = branch.children;
      }
    }
    if (entry.omittedInlineSources) {
      children.push({ key: `omitted-${entry.entryIndex}`, caption: `… +${entry.omittedInlineSources}`, children: [] });
    }
  }
  return roots;
}

export function buildPromptInspectionFlat(entries: readonly PromptPreviewAuditEntrySummary[]): PromptInspectionNode[] {
  return buildPromptInspectionTree(entries).flatMap(function flatten(node): PromptInspectionNode[] {
    return node.entry || node.gap ? [node] : node.children.flatMap(flatten);
  });
}
