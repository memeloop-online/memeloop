import type { PromptPreviewAuditEntrySource, PromptPreviewAuditEntrySummary } from 'memeloop';
import type { PromptAuditSnapshot, PromptRequestComparison } from './promptRequestComparison.js';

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
  sources?: string;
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

const chineseInspectorLabels: PromptExecutionInspectorLabels = {
  tree: '树形视图',
  flat: '消息',
  request: '模型请求',
  back: '返回',
  earlier: '上一页',
  later: '下一页',
  loading: '加载中…',
  error: '加载失败，请重试。',
  empty: '暂无消息',
  editSource: '编辑来源',
  source: source =>
    ({
      prompt: '提示词',
      system: '系统',
      tool: '工具',
      'conversation-message': '对话记录',
      'context-compaction-summary': '对话压缩摘要',
      'preview-input': '当前输入',
    })[source],
  role: role => ({ system: '系统', user: '用户', assistant: '助手', tool: '工具' })[role] ?? role,
};

export function promptInspectorLabels({ locale, labels }: PromptExecutionInspectorProps) {
  const zh = /^zh(?:[-_]|$)/i.test(locale ?? '');
  const inspector = { ...(zh ? chineseInspectorLabels : defaultPromptExecutionInspectorLabels), ...labels };
  return {
    ...inspector,
    sources: inspector.sources ?? (zh ? '提示词来源' : 'Prompt sources'),
    compare: zh ? '比较最近一次实际请求与下次预览' : 'Compare last actual request with next preview',
    cancelComparison: zh ? '取消比较' : 'Cancel comparison',
    comparing: zh ? '正在比较请求…' : 'Comparing requests…',
    unavailable: zh ? '缺少最近一次实际请求或下次预览，无法比较。' : 'The last actual request or next preview is unavailable.',
    comparisonError: zh ? '请求比较失败，请重试。' : 'Could not compare requests. Try again.',
    comparisonSummary: (result: PromptRequestComparison) => comparisonSummary(result, inspector, zh),
  };
}

function comparisonSummary({ commonTools, commonMessages, difference, settingsChanged }: PromptRequestComparison, labels: PromptExecutionInspectorLabels, zh: boolean) {
  const lines: string[] = [];
  if (!difference) {
    lines.push(zh ? '工具定义和消息均相同。' : 'Tool definitions and messages match.');
  } else {
    let change = !difference.previous ? (zh ? '新增' : 'added') : !difference.next ? (zh ? '移除' : 'removed') : (zh ? '修改' : 'modified');
    if (difference.kind === 'tool' && difference.field) {
      change = zh
        ? { name: '名称变化', description: '描述变化', inputSchema: '输入结构变化' }[difference.field]
        : { name: 'name changed', description: 'description changed', inputSchema: 'input schema changed' }[difference.field];
    }
    const position = difference.kind === 'tool'
      ? (zh ? `第 ${commonTools + 1} 个工具定义` : `tool definition #${commonTools + 1}`)
      : (zh ? `第 ${commonMessages + 1} 条消息` : `message #${commonMessages + 1}`);
    lines.push(zh ? `首个变化：${position}（${change}）` : `First change: ${position} (${change})`);
    for (const side of ['previous', 'next'] as const) {
      const hint = difference[side];
      if (!hint) continue;
      const title = side === 'previous' ? (zh ? '最近实际请求' : 'Last actual request') : (zh ? '下次预览' : 'Next preview');
      const details: string[] = [];
      if (typeof hint === 'string') {
        details.push(labels.source('tool'), hint);
      } else {
        const type = zh
          ? { text: '文本', reasoning: '推理', image: '图片', file: '文件', 'tool-call': '工具调用', 'tool-result': '工具结果' }[hint.type]
          : hint.type;
        details.push(labels.role(hint.role), type);
        if (hint.toolName) details.push(hint.toolName);
        if (hint.source) details.push(zh ? `可能来源：${labels.source(hint.source)}` : `Possible source: ${labels.source(hint.source)}`);
        if (hint.caption) details.push(hint.caption);
      }
      lines.push(`${title}${zh ? '：' : ': '}${details.join(' · ')}`);
    }
  }
  lines.push(
    zh
      ? `共同前缀：${commonTools} 个工具定义，${commonMessages} 条消息`
      : `Common prefix: ${commonTools} tool definition${commonTools === 1 ? '' : 's'}, ${commonMessages} message${commonMessages === 1 ? '' : 's'}`,
  );
  if (settingsChanged) lines.push(zh ? '模型路由或其他请求参数不同。' : 'Model routing or other request settings differ.');
  lines.push(
    zh
      ? '本地按工具定义、消息的顺序比较，不代表服务商实际缓存命中。'
      : 'Local comparison of tools followed by messages. This does not indicate a provider cache hit.',
  );
  return lines.join('\n');
}

export interface PromptExecutionInspectorProps extends PromptAuditSnapshot {
  /** Language for built-in labels, including the comparison. Host labels take precedence. */
  locale?: string;
  labels?: Partial<PromptExecutionInspectorLabels>;
  comparison?: {
    /** Which snapshot is already displayed by this inspector. */
    current: 'last-request' | 'next';
    /**
     * Only called on explicit comparison. Open the opposite snapshot for the same
     * conversation on a separate controller, or return null if unavailable.
     * The inspector releases the temporary session after use, including on cancel.
     */
    loadOther(signal: AbortSignal): Promise<(PromptAuditSnapshot & { release(): void }) | null>;
  };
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
  promptId?: string;
  caption?: string;
  source?: PromptPreviewAuditEntrySource;
  entry?: PromptPreviewAuditEntrySummary;
  fieldPaths?: string[];
  /** Flat view has no ancestors to display a message's provenance. */
  sources?: { caption: string; fieldPaths?: string[] }[];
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
      let branch = children.at(-1);
      // A main tree and a named slot can legitimately reuse the same node ID.
      if (!branch || branch.promptId !== part.id || JSON.stringify(branch.fieldPaths) !== JSON.stringify(part.fieldPaths)) {
        branch = { key: `prompt-${entry.entryIndex}-${depth}`, promptId: part.id, caption: part.caption ?? part.id, fieldPaths: part.fieldPaths, children: [] };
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
    if (node.gap) return [node];
    if (!node.entry) return node.children.flatMap(flatten);
    const { promptPath, inlineSources } = node.entry;
    const sources: PromptInspectionNode['sources'] = [];
    if (promptPath?.length) {
      sources.push({ caption: promptPath.map(part => part.caption || part.id).join(' › '), fieldPaths: promptPath.at(-1)?.fieldPaths });
    }
    for (const part of inlineSources ?? []) {
      if (part.fieldPaths?.length) sources.push({ caption: part.caption || part.id, fieldPaths: part.fieldPaths });
    }
    return sources.length ? [{ ...node, sources }] : [node];
  });
}
