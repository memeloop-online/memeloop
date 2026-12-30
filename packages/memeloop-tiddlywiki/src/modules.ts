import { Ajv, type ValidateFunction } from 'ajv';
import { wikiToolSource } from './promptTools.js';
import { revisionOf } from './revision.js';
import { asWikiInstance, type WikiInstance } from './types.js';

const toolTag = '$:/tags/AI/Tool';
const hookTag = '$:/tags/AI/Hook';

export interface WikiModuleTool {
  title: string;
  source: ReturnType<typeof wikiToolSource>;
  name: string;
  description: string;
  parameters: Record<string, unknown> & { type: 'object' };
  language: string;
  revision: string;
}

export interface WikiModuleHook {
  title: string;
  point: string;
  revision: string;
}

type Handler = (input: unknown, context: { $tw: WikiInstance; workspaceId: string; signal: AbortSignal }) => unknown;

// Descriptors cross structured-clone and JSON boundaries. Compare their complete
// JSON data, including the schema, without relying on object identity or key order.
function sameSnapshot(expected: unknown, actual: unknown): boolean {
  if (expected === actual) return true;
  if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object') return false;
  if (Array.isArray(expected) !== Array.isArray(actual)) return false;
  const keys = Object.keys(expected);
  return keys.length === Object.keys(actual).length && keys.every(key => Object.hasOwn(actual, key) && sameSnapshot(Reflect.get(expected, key), Reflect.get(actual, key)));
}

/** Create once after TW boots. Discovery reads live fields but never requires a module. */
export function createWikiModules(instance: unknown, workspaceId: string) {
  const $tw = asWikiInstance(instance);
  const { wiki, modules } = $tw;
  const validators = new Map<string, { revision: string; validate: ValidateFunction }>();
  const boot = new Map<string, { registration: object; type: string; source: string }>();
  for (const [title, registration] of Object.entries(modules.titles)) {
    const { moduleType: type, definition: source } = registration;
    if ((type === 'ai-tool' || type === 'ai-hook' || type === 'ai-provider') && typeof source === 'string' && !title.startsWith('.')) {
      boot.set(title, { registration, type, source });
    }
  }

  // TW also resolves relative names, suffixes and host packages. Require an
  // exact, unchanged registration before handing a title to modules.execute.
  function registered(title: string, type: 'ai-tool' | 'ai-hook' | 'ai-provider') {
    const original = boot.get(title);
    if (!title || !original || original.type !== type || !Object.hasOwn(modules.titles, title)) return;
    const current = modules.titles[title];
    if (current !== original.registration || current.moduleType !== type || current.definition !== original.source) return;
    const entry = wiki.getTiddler(title);
    if (
      !entry || entry.isDraft() || entry.fields.title !== title || entry.fields.type !== 'application/javascript' ||
      entry.fields['module-type'] !== type || entry.fields.text !== original.source
    ) return;
    return entry;
  }

  function origin(title: string) {
    return [title, wiki.tiddlerExists(title) ? null : wiki.getShadowSource(title) ?? null];
  }

  function resolveHook(title: string) {
    const declaration = wiki.getTiddler(title);
    if (!declaration?.hasTag(hookTag) || declaration.isDraft()) return;
    const point = declaration.getFieldString('ai-hook', '');
    if (!/^[^@\s]+@[1-9]\d*$/u.test(point)) return;
    const key = declaration.getFieldString('ai-entry', '').trim();
    const entry = registered(key, 'ai-hook');
    if (!entry) return;
    const revision = revisionOf([workspaceId, origin(title), point, origin(key), entry.fields.text]);
    return { descriptor: { title, point, revision }, key };
  }

  function resolveTool(title: string) {
    const entry = registered(title, 'ai-tool');
    if (!entry?.hasTag(toolTag)) return;
    const field = (key: string) => entry.getFieldString(key, '').trim();
    const name = field('name');
    const description = field('description');
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !description) return;
    const source = wikiToolSource(wiki, title, 'ai-tool', entry);
    const { language } = source;
    try {
      const schema: unknown = JSON.parse(field('parameters'));
      if (!schema || typeof schema !== 'object' || Array.isArray(schema) || !('type' in schema) || schema.type !== 'object' || '$async' in schema) return;
      const parameters = schema as WikiModuleTool['parameters'];
      const revision = revisionOf([workspaceId, origin(title), name, description, language, parameters, entry.fields.text]);
      let cached = validators.get(title);
      if (cached?.revision !== revision) {
        // Keep schema IDs and refs local to one tool. Never coerce, add defaults or strip input.
        const validate = new Ajv({ strict: true, ownProperties: true }).compile(parameters);
        cached = { revision, validate };
        validators.set(title, cached);
      }
      return { descriptor: { title, name, description, language, parameters, revision, source }, validate: cached.validate };
    } catch {
      // A broken schema disables just its own tool, including during revalidation.
      validators.delete(title);
      return;
    }
  }

  async function invoke(title: string, input: unknown, signal = new AbortController().signal) {
    signal.throwIfAborted();
    let execute: unknown;
    try {
      execute = modules.execute(title, '')?.execute;
    } catch {
      // TW loader errors (notably SyntaxError) can contain the module source.
      throw new Error('Wiki module could not be loaded');
    }
    if (typeof execute !== 'function') throw new Error('Wiki module must export execute');
    const result = await (execute as Handler)(input, { $tw, workspaceId, signal });
    signal.throwIfAborted();
    // A Node TW module runs in its own JS realm. Transfer its return value as
    // data, just as the desktop worker does, before Core checks its shape.
    return structuredClone(result);
  }

  return {
    providerRevision(title: string) {
      const entry = registered(title, 'ai-provider');
      return entry && revisionOf([workspaceId, origin(title), entry.fields.text]);
    },

    async transformProvider(title: string, revision: string, input: unknown, signal?: AbortSignal) {
      const entry = registered(title, 'ai-provider');
      if (!entry || revisionOf([workspaceId, origin(title), entry.fields.text]) !== revision) throw new Error('Wiki provider changed');
      try {
        return await invoke(title, structuredClone(input), signal);
      } catch {
        signal?.throwIfAborted();
        throw new Error('Wiki provider transform failed');
      }
    },
    listTools(): WikiModuleTool[] {
      const tools: WikiModuleTool[] = [];
      for (const title of wiki.getTiddlersWithTag(toolTag)) {
        const tool = resolveTool(title);
        if (tool) tools.push(tool.descriptor);
      }
      return tools;
    },

    listHooks(): WikiModuleHook[] {
      const hooks: WikiModuleHook[] = [];
      for (const title of wiki.getTiddlersWithTag(hookTag)) {
        const hook = resolveHook(title);
        if (hook) hooks.push(hook.descriptor);
      }
      return hooks;
    },

    async executeTool(descriptor: WikiModuleTool, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
      signal?.throwIfAborted();
      const tool = resolveTool(descriptor.title);
      if (!tool || !sameSnapshot(tool.descriptor, descriptor)) throw new Error('Wiki tool unavailable or changed; refresh the tool list');
      if (!tool.validate(input)) throw new TypeError(`Invalid Wiki tool arguments: ${tool.validate.errors?.[0]?.message}`);
      return await invoke(tool.descriptor.title, input, signal);
    },

    async executeHook(descriptor: WikiModuleHook, input: unknown, signal?: AbortSignal): Promise<unknown> {
      signal?.throwIfAborted();
      const hook = resolveHook(descriptor.title);
      if (!hook || !sameSnapshot(hook.descriptor, descriptor)) throw new Error('Wiki hook unavailable or changed; refresh the hook list');
      return await invoke(hook.key, input, signal);
    },
  };
}
