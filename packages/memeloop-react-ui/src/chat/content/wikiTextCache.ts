import type { WikiTextRenderer } from './useWikiTextPreview.js';

interface FinalRender {
  revision: number;
  text: string;
  html: string;
}

// The host callback owns the Wiki identity. Keep at most one completed version
// per message, without retaining the host or caching live promises/signals.
const completed = new WeakMap<WikiTextRenderer, Map<string, FinalRender>>();
const MAX_MESSAGES = 64;
const MAX_ENTRY_CHARS = 64 * 1024;

export function cachedWikiText(render: WikiTextRenderer, key: string, revision: number | undefined, text: string) {
  if (revision === undefined) return;
  const cache = completed.get(render);
  const hit = cache?.get(key);
  if (!cache || !hit || hit.revision !== revision || hit.text !== text) return;
  cache.delete(key);
  cache.set(key, hit);
  return hit.html;
}

export function cacheWikiText(render: WikiTextRenderer, key: string, revision: number | undefined, text: string, html: string) {
  if (revision === undefined || text.length + html.length > MAX_ENTRY_CHARS) return;
  const cache = completed.get(render) ?? new Map<string, FinalRender>();
  cache.delete(key);
  if (cache.size >= MAX_MESSAGES) cache.delete(cache.keys().next().value!);
  cache.set(key, { revision, text, html });
  completed.set(render, cache);
}
