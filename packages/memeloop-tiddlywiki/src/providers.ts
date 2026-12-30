import {
  applyProviderModelRouteDefaults, assertPortableLlmRequest, assertPortableLlmStreamPart, type ILLMProvider, normalizeProviderAccountConfig,
  type PortableLlmRequest, type PortableLlmStreamPart, type ProviderAccountConfig, ProviderRegistry, resolveAgentModelRoute,
  type ResolvedAgentModelRoute,
} from 'memeloop';
import { createWikiModules } from './modules.js';
import { revisionOf } from './revision.js';
import { asWikiInstance } from './types.js';

export const wikiProviderTag = '$:/tags/AI/Provider';

export interface WikiProviderDefinition {
  plugin: string;
  id: string;
  name: string;
  account: ProviderAccountConfig;
}

export interface WikiProviderDescriptor extends WikiProviderDefinition {
  workspaceId: string;
  title: string;
  revision: string;
  moduleTitle?: string;
}

export interface WikiProviderSelection {
  /** Pinned by the owner, never inferred from the current Wiki. */
  revision: string;
  conversationId: string;
  providerId: string;
  modelId: string;
  remotePeerId?: string;
  runId?: string;
  signal?: AbortSignal;
}

/** Owner-only. Never serialize the grant or expose it to a module. */
export interface WikiProviderGrant {
  revision: string;
  account: ProviderAccountConfig;
  provider: ILLMProvider;
  /** Must check live consent, account and conversation/run ownership. */
  isCurrent(): boolean;
  /** Separate explicit opt-in for trusted code, pinned to the descriptor. */
  trustedModuleRevision?: string;
}

export type AuthorizeWikiProvider = (
  descriptor: WikiProviderDescriptor, selection: WikiProviderSelection,
) => Promise<WikiProviderGrant | undefined>;

export interface WikiProviderHost {
  list(): WikiProviderDescriptor[];
  resolve(selection: WikiProviderSelection, authorize: AuthorizeWikiProvider): Promise<ResolvedAgentModelRoute>;
  dispose(): void;
}

function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 256) throw new TypeError();
  return value.trim();
}

function fields(value: unknown, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new TypeError();
  return value as Record<string, unknown>;
}

export function wikiProviderEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || /[?#]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (url.username || url.password) return;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return;
    return url.href.replace(/\/+$/, '');
  } catch {
    return;
  }
}

function parseModel(raw: unknown) {
  const model = fields(raw, ['modelId', 'wireModelId', 'apiMode', 'limit', 'requestDefaults', 'reasoning', 'reasoningEfforts']);
  const { apiMode, reasoning, reasoningEfforts } = model;
  const limit = model.limit === undefined ? undefined : fields(model.limit, ['context', 'input', 'output']);
  const defaults = model.requestDefaults === undefined ? undefined : fields(model.requestDefaults, ['reasoningEffort']);
  if (defaults && defaults.reasoningEffort === undefined) throw new TypeError();
  if (limit && !Object.keys(limit).length) throw new TypeError();
  if (reasoning !== undefined && typeof reasoning !== 'boolean') throw new TypeError();
  if (reasoningEfforts !== undefined && !Array.isArray(reasoningEfforts)) throw new TypeError();
  if (defaults && reasoningEfforts && !reasoningEfforts.includes(defaults.reasoningEffort)) throw new TypeError();
  if (reasoning === false && (defaults || reasoningEfforts?.length)) throw new TypeError();
  return {
    modelId: text(model.modelId), wireModelId: text(model.wireModelId), apiMode,
    ...(limit && { limit }), ...(defaults && { requestDefaults: defaults }),
    ...(reasoning !== undefined && { reasoning }), ...(reasoningEfforts && { reasoningEfforts }),
  };
}

/** Legacy declarations retain the desktop digest. A module is never selected by JSON. */
export function parseWikiProviderDefinition(workspaceId: string, source: string): WikiProviderDefinition | undefined {
  if (!workspaceId.trim() || typeof source !== 'string' || source.length > 65_536) return;
  try {
    const data = fields(JSON.parse(source), ['plugin', 'id', 'name', 'baseUrl', 'models']);
    const plugin = text(data.plugin);
    const id = text(data.id);
    const name = text(data.name);
    const baseUrl = wikiProviderEndpoint(data.baseUrl);
    if (!baseUrl || !Array.isArray(data.models) || !data.models.length || data.models.length > 128) return;
    const models = data.models.map(parseModel);
    const providerId = 'wiki-local-' + revisionOf([workspaceId, plugin, id, baseUrl, models]);
    const routes = models.map(({ reasoning: _reasoning, reasoningEfforts: _efforts, ...route }) => route);
    const catalog = models.map(model => ({
      id: model.modelId, name: model.modelId, attachment: false, toolCall: false,
      reasoning: model.reasoning ?? Boolean(model.reasoningEfforts?.length || model.requestDefaults),
      ...(model.reasoningEfforts && { reasoningEfforts: model.reasoningEfforts }),
      ...(model.limit && { limit: { ...model.limit } }),
    }));
    const account = normalizeProviderAccountConfig({
      providerId, providerType: 'openai-compatible', baseUrl, models: routes,
      catalogProvider: { id: providerId, name, env: [], models: catalog },
    });
    return { plugin, id, name, account };
  } catch {
    // Never reflect invalid data (possibly a credential) into diagnostics.
    return;
  }
}

type Modules = ReturnType<typeof createWikiModules>;

function denied(): never {
  throw new Error('Wiki provider unavailable');
}

/** Only portable messages and text deltas cross the module boundary. */
function wrapProvider(
  grant: WikiProviderGrant, descriptor: WikiProviderDescriptor, selection: WikiProviderSelection,
  check: () => void, transform?: (input: unknown, signal?: AbortSignal) => Promise<unknown>,
): ILLMProvider {
  const { providerId, modelId, conversationId } = selection;
  const route = descriptor.account.models.find(model => model.modelId === modelId) ?? denied();
  return {
    name: providerId, modelId,
    async *chat(request: PortableLlmRequest) {
      assertPortableLlmRequest(request);
      const signal = selection.signal && request.signal && selection.signal !== request.signal
        ? AbortSignal.any([selection.signal, request.signal])
        : selection.signal ?? request.signal;
      const verify = () => {
        signal?.throwIfAborted();
        check();
      };
      verify();
      if (
        request.conversationId !== conversationId || request.providerId !== providerId || request.logicalModelId !== modelId ||
        request.apiMode !== route.apiMode || request.wireModelId !== route.wireModelId || request.providerOptions !== undefined ||
        (selection.remotePeerId !== undefined && !selection.runId?.trim())
      ) denied();
      const prepared = { ...applyProviderModelRouteDefaults(route, request), ...(signal && { signal }) };
      const catalog = descriptor.account.catalogProvider?.models.find(model => model.id === modelId);
      if (prepared.reasoningEffort && catalog?.reasoningEfforts && !catalog.reasoningEfforts.includes(prepared.reasoningEffort)) denied();
      if (transform) {
        const messages = await transform({ phase: 'request', modelId, messages: prepared.messages }, signal);
        const updated = { ...prepared, messages };
        assertPortableLlmRequest(updated);
        prepared.messages = updated.messages;
        verify();
      }
      const result = await grant.provider.chat(prepared);
      verify();
      const parts: AsyncIterable<PortableLlmStreamPart> | PortableLlmStreamPart[] = typeof result === 'string'
        ? [{ type: 'text-delta', id: 'wiki', text: result }]
        : Symbol.asyncIterator in result ? result : [result];
      for await (const part of parts) {
        verify();
        assertPortableLlmStreamPart(part);
        if (transform && part.type === 'text-delta') {
          const text = await transform({ phase: 'response', modelId, text: part.text }, signal);
          verify();
          const updated = { ...part, text };
          assertPortableLlmStreamPart(updated);
          yield updated;
        } else {
          yield part;
        }
        verify();
      }
      verify();
    },
  };
}

/** One host per boot. No global registrations or persisted permission cache. */
export function createWikiProviderHost(options: {
  instance: unknown;
  workspaceId: string;
  access?: 'read' | 'trusted';
  isActive?: () => boolean;
  allowConversation?: (conversationId: string, runId?: string) => boolean;
}, modules: Modules = createWikiModules(options.instance, options.workspaceId)): WikiProviderHost {
  const { wiki } = asWikiInstance(options.instance);
  const { workspaceId, access, isActive, allowConversation } = options;
  let disposed = false;
  const active = () => !disposed && (isActive?.() ?? true);

  function read(title: string) {
    const entry = wiki.getTiddler(title);
    if (!entry || entry.isDraft() || !entry.hasTag(wikiProviderTag) || entry.fields.title !== title || typeof entry.fields.text !== 'string') return;
    const definition = parseWikiProviderDefinition(workspaceId, entry.fields.text);
    if (!definition) return;
    const moduleTitle = entry.getFieldString('ai-entry', '').trim();
    const moduleRevision = moduleTitle && access === 'trusted' ? modules.providerRevision(moduleTitle) : undefined;
    if (moduleTitle && !moduleRevision) return;
    const origin = wiki.tiddlerExists(title) ? null : wiki.getShadowSource(title);
    const revision = revisionOf([workspaceId, title, origin, definition.name, definition.account.providerId, moduleRevision]);
    if (moduleTitle) definition.account = { ...definition.account, providerId: 'wiki-local-' + revision, catalogProvider: {
      ...definition.account.catalogProvider!, id: 'wiki-local-' + revision,
    } };
    const descriptor = { ...definition, workspaceId, title, revision, ...(moduleTitle && { moduleTitle }) };
    return { descriptor, moduleRevision };
  }

  function list() {
    if (!active()) return [];
    return wiki.getTiddlersWithTag(wikiProviderTag).flatMap(title => {
      const current = read(title);
      return current ? [current.descriptor] : [];
    });
  }

  return {
    list,
    dispose() { disposed = true; },
    async resolve(input, authorize) {
      const selection = Object.freeze({ ...input });
      const { conversationId, providerId, modelId, signal, runId, remotePeerId } = selection;
      const allowed = () => {
        signal?.throwIfAborted();
        if (!active() || !conversationId.trim() || (remotePeerId !== undefined && !remotePeerId.trim()) ||
          (allowConversation && !allowConversation(conversationId, runId))) denied();
      };
      allowed();
      const matches = list().filter(item => item.account.providerId === providerId);
      if (matches.length !== 1) denied();
      const descriptor = matches[0];
      const { moduleTitle, title, revision, account } = descriptor;
      if (selection.revision !== revision || !account.models.some(model => model.modelId === modelId)) denied();
      const moduleRevision = moduleTitle && modules.providerRevision(moduleTitle);
      const grant = await authorize(structuredClone(descriptor), selection) ?? denied();
      const check = () => {
        allowed();
        const local = grant.account;
        if (
          grant.revision !== revision || !Object.is(grant.isCurrent(), true) || local.enabled === false || local.providerType !== 'openai-compatible' ||
          local.providerId.startsWith('wiki-local-') || wikiProviderEndpoint(local.baseUrl) !== account.baseUrl ||
          grant.provider.name !== providerId || (moduleTitle && grant.trustedModuleRevision !== revision) ||
          read(title)?.descriptor.revision !== revision
        ) denied();
      };
      check();
      const transform = moduleTitle && moduleRevision
        ? (input: unknown, signal?: AbortSignal) => modules.transformProvider(moduleTitle, moduleRevision, input, signal)
        : undefined;
      const registry = new ProviderRegistry();
      const provider = wrapProvider(grant, descriptor, selection, check, transform);
      const registration = registry.register({ kind: 'host', ownerId: providerId }, provider, { models: account.models });
      try {
        const route = resolveAgentModelRoute(registry, { providerId, modelId });
        return { ...route, catalogModel: account.catalogProvider?.models.find(model => model.id === modelId) };
      } finally {
        registration.dispose();
      }
    },
  };
}
