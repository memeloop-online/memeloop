import type { PromptPreviewEntryProvenance, PromptPreviewPromptPathNode } from '../agent-management/types.js';
import { MAX_PROMPT_PREVIEW_INLINE_BYTES, MAX_PROMPT_PREVIEW_INLINE_SOURCES } from '../agent-management/types.js';
import type { ChatMessage } from '../conversation/index.js';
import { canonicalJsonBytes } from '../encoding/canonicalJson.js';
import type { PortableLlmToolDefinition } from '../llm/request.js';
import { normalizeWorkflowProfile } from '../loopAPI/workflowProfile.js';
import { safeErrorMessageFromUnknown } from '../safeError.js';

import { createAgentFrameworkHooks, resolvePromptPluginMap, runProcessPromptsHooks } from '../tools/pluginRegistry.js';
import type { AgentFrameworkContext } from '../types.js';
import type { AgentPromptDescription, PromptNode, PromptPluginConfig } from './types.js';

/** 将 prompt 节点 `id` 映射到 agentFrameworkConfig.prompts 树中的索引路径（供 UI / schema 注解）。 */
export function collectPromptSourcePaths(
  prompts: PromptNode[],
  basePath = 'agentFrameworkConfig.prompts',
): Record<string, string> {
  const out: Record<string, string> = {};
  function walk(nodes: PromptNode[], prefix: string): void {
    nodes.forEach((n, index) => {
      const p = `${prefix}.${index}`;
      if (n.id) {
        out[n.id] = p;
      }
      if (n.children?.length) {
        walk(n.children, `${p}.children`);
      }
    });
  }
  walk(prompts, basePath);
  return out;
}

const logger = {
  debug: (..._arguments: unknown[]) => {},
  info: (..._arguments: unknown[]) => {},
  warn: (..._arguments: unknown[]) => {},
  error: (..._arguments: unknown[]) => {},
};

export interface PromptConcatContext {
  messages: ChatMessage[];
}

/** 扁平化后的 LLM 消息（不依赖 peer `ai` 包导出，避免 d.ts 与 SDK 主版本不一致） */
export type PromptFlatModelMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: unknown;
};

export function findPromptById(
  prompts: PromptNode[],
  id: string,
): { prompt: PromptNode; parent: PromptNode[]; index: number } | undefined {
  for (let index = 0; index < prompts.length; index++) {
    const prompt = prompts[index];
    if (prompt.id === id) {
      return { prompt, parent: prompts, index };
    }
    if (prompt.children) {
      const found = findPromptById(prompt.children, id);
      if (found) return found;
    }
  }
  return undefined;
}

export function flattenPrompts(
  prompts: PromptNode[],
  onMessage?: (path: readonly PromptNode[], inline: readonly { node: PromptNode; depth: number }[], total: number) => void,
): PromptFlatModelMessage[] {
  const result: PromptFlatModelMessage[] = [];
  const inline: { node: PromptNode; depth: number }[] = [];
  let total = 0;

  function processPrompt(prompt: PromptNode, depth = 0): string {
    let text = prompt.text ?? '';
    if (prompt.children) {
      for (const child of prompt.children) {
        if (child.enabled !== false && !child.role) {
          const start = total;
          if (onMessage && total++ < MAX_PROMPT_PREVIEW_INLINE_SOURCES) inline.push({ node: child, depth: depth + 1 });
          const content = processPrompt(child, depth + 1);
          if (!content) {
            // A container with only role-bearing descendants contributes no inline text.
            total = start;
            if (inline.length > start) inline.length = start;
          }
          text += content;
        }
      }
    }
    return text;
  }

  function collectRolePrompts(nodes: PromptNode[], ancestors: readonly PromptNode[] = []): void {
    for (const prompt of nodes) {
      if (prompt.enabled === false) continue;

      // An inline child belongs to the nearest message. Its descendants may
      // still introduce their own roles, so keep walking the tree.
      if (ancestors.length === 0 || prompt.role) {
        inline.length = 0;
        total = 0;
        const content = processPrompt(prompt).trim();
        if (content || prompt.role) {
          result.push({ role: prompt.role ?? 'system', content });
          onMessage?.([...ancestors, prompt], inline, total);
        }
      }

      if (prompt.children) {
        collectRolePrompts(prompt.children, [...ancestors, prompt]);
      }
    }
  }

  collectRolePrompts(prompts);
  return result;
}

export interface PromptConcatPluginPreview {
  id: string;
  toolId?: string;
  caption?: string;
}

export interface PromptConcatStreamState {
  processedPrompts: PromptNode[];
  flatPrompts: PromptFlatModelMessage[];
  step: 'flatten' | 'complete' | 'plugin' | 'finalize';
  isComplete: boolean;
  /** prompt 节点 id → JSON 路径（如 agentFrameworkConfig.prompts.0） */
  sourcePaths?: Record<string, string>;
  /** Desktop UI: plugin currently being processed. */
  currentPlugin?: PromptConcatPluginPreview;
  /** Desktop UI: progress value between 0 and 1. */
  progress?: number;
  /** Turn-scoped native tools contributed by prompt plugins. */
  modelTools: PortableLlmToolDefinition[];
  /** Aligned with flatPrompts, captured in the same plugin/flatten pass. */
  provenance?: PromptPreviewEntryProvenance[];
}

export interface PromptConcatOptions {
  readAttachmentFile?: (path: string) => Promise<Uint8Array>;
}

/** Compile the template only. The execution path projects structured history separately. */
export async function compilePromptTemplate(
  agentConfig: AgentPromptDescription,
  messages: ChatMessage[],
  agentFrameworkContext: AgentFrameworkContext,
  guides?: (modelTools: readonly PortableLlmToolDefinition[], includeGuides: boolean) => PromptNode[],
): Promise<PromptConcatStreamState & { provenance: PromptPreviewEntryProvenance[]; scriptTools: ReadonlySet<string> }> {
  const frameworkConfig = normalizeWorkflowProfile(agentConfig).agentFrameworkConfig;
  const promptConfigs: PromptNode[] = frameworkConfig?.prompts ?? [];
  const plugins: PromptPluginConfig[] = frameworkConfig?.plugins.filter(plugin => plugin.enabled !== false) ?? [];
  const editablePaths = new Map<string, string[]>();
  const collectEditablePaths = (nodes: PromptNode[], parent: string[]) => {
    for (const node of nodes) {
      const path = [...parent, node.id];
      editablePaths.set(node.id, path);
      if (node.children) collectEditablePaths(node.children, path);
    }
  };
  collectEditablePaths(promptConfigs, ['prompts']);

  const hooks = createAgentFrameworkHooks();
  const modelTools = new Map<string, PortableLlmToolDefinition>();
  const scriptTools = new Set<string>();
  if (plugins.length) {
    const pluginMap = resolvePromptPluginMap(agentFrameworkContext);
    for (const toolId of new Set(plugins.map(plugin => plugin.toolId))) {
      pluginMap.get(toolId)?.(hooks);
    }
  }

  // Run processPrompts hooks once per plugin so each handler sees its own toolConfig.
  // Desktop defineTool handlers check toolConfig.toolId and skip non-matching plugins.
  let processedContext = { prompts: promptConfigs };
  for (let index = 0; index < plugins.length; index++) {
    const plugin = plugins[index];
    processedContext = await runProcessPromptsHooks(hooks, {
      prompts: processedContext.prompts,
      messages,
      toolConfig: plugin,
      pluginIndex: index,
      agentFrameworkContext,
      registerModelTool: (tool: PortableLlmToolDefinition, options?: { scriptCallable?: boolean }) => {
        if (modelTools.has(tool.name)) {
          throw new Error(`Prompt plugins registered duplicate model tool: ${tool.name}`);
        }
        modelTools.set(tool.name, tool);
        if (options?.scriptCallable) scriptTools.add(tool.name);
      },
    });
  }

  const registeredTools = [...modelTools.values()];
  const order = agentFrameworkContext.workflowCapabilities?.promptTemplate ?? ['profile'];
  // Resolve tool-name collisions even when the workflow omits the guide segment.
  const toolGuides = guides?.(registeredTools, order.includes('toolGuides')) ?? [];
  const fromSlot = (nodes: PromptNode[], parent: string[]): PromptNode[] =>
    nodes.map(node => {
      const source = [...parent, node.id];
      return { ...node, source, ...(node.children && { children: fromSlot(node.children, source) }) };
    });
  const processed = order.flatMap(part => {
    if (part === 'profile') return processedContext.prompts;
    if (part === 'toolGuides') return toolGuides;
    const slot = part.slice('persona:'.length);
    const trees = frameworkConfig?.promptTrees;
    return trees && Object.hasOwn(trees, slot) ? fromSlot(trees[slot], ['promptTrees', slot]) : [];
  });
  const sourceNode = (node: PromptNode): PromptPreviewPromptPathNode => {
    const fieldPaths = Array.isArray(node.source) && node.source.every(part => typeof part === 'string')
      ? node.source
      : editablePaths.get(node.id);
    return {
      id: node.id,
      ...(node.caption === undefined ? {} : { caption: node.caption }),
      ...(fieldPaths === undefined ? {} : { fieldPaths: [...fieldPaths] }),
    };
  };
  const provenance: PromptPreviewEntryProvenance[] = [];
  const flat = flattenPrompts(processed, (path, inline, total) => {
    const inlineSources: NonNullable<PromptPreviewEntryProvenance['inlineSources']> = [];
    let bytes = 2; // JSON array brackets
    for (const { node, depth } of inline) {
      const source = { ...sourceNode(node), depth };
      try {
        bytes += canonicalJsonBytes(source, { maxBytes: MAX_PROMPT_PREVIEW_INLINE_BYTES }).byteLength + (inlineSources.length ? 1 : 0);
      } catch {
        // Optional audit metadata must never prevent a model call.
        break;
      }
      if (bytes > MAX_PROMPT_PREVIEW_INLINE_BYTES) break;
      inlineSources.push(source);
    }
    provenance.push({
      source: 'prompt',
      promptPath: path.map(sourceNode),
      ...(inlineSources.length ? { inlineSources } : {}),
      ...(total > inlineSources.length ? { omittedInlineSources: total - inlineSources.length } : {}),
    });
  });

  return {
    processedPrompts: processed,
    flatPrompts: flat,
    step: 'complete',
    isComplete: true,
    sourcePaths: collectPromptSourcePaths(processed),
    modelTools: registeredTools,
    scriptTools,
    provenance,
  };
}

export async function* promptConcatStream(
  agentConfig: AgentPromptDescription,
  messages: ChatMessage[],
  agentFrameworkContext: AgentFrameworkContext,
  options?: PromptConcatOptions,
): AsyncGenerator<PromptConcatStreamState, PromptConcatStreamState, unknown> {
  const state = await compilePromptTemplate(agentConfig, messages, agentFrameworkContext);
  const { flatPrompts: flat, provenance } = state;
  // Standalone callers expect the latest user input as well as the template.
  const last = messages[messages.length - 1];
  if (last && last.role === 'user') {
    const beforeInput = flat.length;
    const content = last.content;
    const fileMeta = (last as ChatMessage & { metadata?: { file?: { path?: string } } }).metadata
      ?.file;
    if (fileMeta?.path && options?.readAttachmentFile) {
      try {
        const buf = await options.readAttachmentFile(fileMeta.path);
        flat.push({
          role: 'user',
          content: [
            { type: 'image', image: buf },
            { type: 'text', text: content },
          ],
        });
      } catch (error) {
        logger.error('failed to read attached file', {
          error: safeErrorMessageFromUnknown(error, { fallback: 'Attachment read failed' }),
          path: fileMeta.path,
        });
      }
    } else if (fileMeta?.path && !options?.readAttachmentFile) {
      flat.push({
        role: 'user',
        content: `[attached path: ${fileMeta.path}]\n${content}`,
      });
    } else {
      flat.push({ role: 'user', content });
    }
    if (flat.length > beforeInput) {
      provenance.push({ source: 'conversation-message', messageId: last.messageId });
    }
  }

  yield state;
  return state;
}
