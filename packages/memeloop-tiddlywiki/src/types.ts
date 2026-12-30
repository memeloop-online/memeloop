/** Structural subset used by the adapter. Applications keep their own TW types. */
export interface WikiTiddler {
  fields: { title: string; text?: string; type?: string; [key: string]: unknown };
  isDraft(): boolean;
  hasTag(tag: string): boolean;
  getFieldString(key: string, defaultValue?: string): string;
}

export interface WikiInstance {
  Tiddler: new(fields: Record<string, unknown>) => WikiTiddler;
  wiki: {
    getTiddler(title: string): WikiTiddler | undefined;
    getShadowSource(title: string): string | null | undefined;
    tiddlerExists(title: string): boolean;
    getTiddlersWithTag(tag: string): string[];
    renderTiddler(outputType: string, title: string): string;
    filterTiddlers(filter: string, widget?: unknown): string[];
    makeWidget(parser: null, options: { parentWidget: unknown }): {
      addEventListener(type: string, handler: (event: { paramObject?: unknown }) => boolean): void;
      removeEventListener(type: string, handler: (event: { paramObject?: unknown }) => boolean): void;
    };
    invokeActionString(text: string, event: null, variables: Record<string, string>, options: { parentWidget: unknown }): void;
    getChangeCount(title: string): number;
    addTiddler(tiddler: unknown): void;
  };
  rootWidget: { makeFakeWidgetWithVariables(variables: Record<string, string>): unknown };
  modules: {
    titles: Record<string, { definition: unknown; moduleType: string }>;
    execute(title: string, root: string): { execute?: unknown };
  };
}

export function wikiLanguage(value: string): string {
  try {
    return Intl.getCanonicalLocales(value)[0] ?? 'und';
  } catch {
    return 'und';
  }
}

export function asWikiInstance(instance: unknown): WikiInstance {
  const candidate = instance as Partial<WikiInstance> | undefined;
  if (typeof candidate?.wiki?.getTiddler !== 'function' || typeof candidate.wiki.getTiddlersWithTag !== 'function') {
    throw new TypeError('Expected a booted TiddlyWiki instance');
  }
  return candidate as WikiInstance;
}
