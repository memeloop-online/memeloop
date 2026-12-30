import { Ajv } from 'ajv';
import type { ScriptToolSource } from 'memeloop/scripts';
import { assertWikiOperationInput, wikiOperations } from './operations.js';
import { revisionOf } from './revision.js';
import { type WikiInstance, wikiLanguage, type WikiTiddler } from './types.js';

type PromptRole = 'Actions' | 'DataSource';

/** Apply existing operation denials to narrower entries, never resolve a call by parsing a name. */
export function wikiPromptOperation(name: string): WikiPromptTool['operation'] | undefined {
  if (/^wiki:action[:#]/u.test(name)) return 'wiki-run-action';
  if (/^wiki:query[:#]/u.test(name)) return 'wiki-run-query';
  return undefined;
}

export interface WikiPromptTool {
  name: string;
  source: ScriptToolSource;
  description: string;
  parameters: Record<string, unknown>;
  operation: 'wiki-run-action' | 'wiki-run-query';
  declared: boolean;
  /** Original schema retained across serialized snapshots for consent checks. */
  variableParameters?: Record<string, unknown>;
}

export function wikiToolSource(
  wiki: Pick<WikiInstance['wiki'], 'getShadowSource' | 'tiddlerExists' | 'getTiddler'>,
  tiddlerTitle: string,
  type: ScriptToolSource['type'],
  tiddler = wiki.getTiddler(tiddlerTitle),
): ScriptToolSource & { language: string } {
  const language = wikiLanguage(tiddler?.getFieldString('language', '') ?? '');
  const pluginTitle = wiki.getShadowSource(tiddlerTitle) ?? undefined;
  if (pluginTitle === undefined) return { type, tiddlerTitle, language, origin: 'local' };
  return { type, tiddlerTitle, language, pluginTitle, origin: wiki.tiddlerExists(tiddlerTitle) ? 'override' : 'shadow' };
}

/** `:` separates these names from JS module IDs. Keep opaque titles intact
 * except for RPC-invalid characters and the escape marker itself. */
export function wikiPromptToolName(role: PromptRole, title: string): string {
  const prefix = role === 'Actions' ? 'wiki:action' : 'wiki:query';
  const escaped = title.replace(/[%\p{Cc}]|\s+$/gu, part => encodeURIComponent(part));
  const name = `${prefix}:${escaped}`;
  // The SDK bounds both the UTF-8 name and its JSON encoding (+ two quotes).
  return new TextEncoder().encode(JSON.stringify(name)).length <= 514 ? name : `${prefix}#${revisionOf(title)}`;
}

function compile(parameters: Record<string, unknown>) {
  if (parameters.type !== 'object' || '$async' in parameters) throw new TypeError('Expected an object schema');
  return new Ajv({ strict: true, ownProperties: true }).compile(parameters);
}

// Avoid recompiling every schema on every directory recheck. TW replaces
// tiddlers on edit; retain neither titles nor superseded tiddlers here.
const compiled = new WeakMap<WikiTiddler, { text: string; validate: ReturnType<typeof compile> }>();

const { offset, limit } = wikiOperations['wiki-run-query'].parameters.properties;
const pagination = { offset, limit };

function pageControls(schema: Record<string, unknown>) {
  const properties = schema.properties ?? {};
  const patterns = Object.keys(schema.patternProperties ?? {});
  return Object.keys(pagination).filter(key => !Object.hasOwn(properties, key)
    && !patterns.some(pattern => new RegExp(pattern, 'u').test(key)));
}

// Discovery describes the combined envelope. Object-wide constraints such as
// maxProperties and conditionals apply only to variables, never to that envelope.
function queryParameters(schema: Record<string, unknown>) {
  const controls = pageControls(schema);
  if (!controls.length) return schema;
  const properties = Object.fromEntries(Object.entries(pagination).filter(([key]) => controls.includes(key)));
  const exposed = Object.fromEntries(Object.entries(schema).filter(([key]) => [
    'type', 'title', 'description', 'required', 'additionalProperties', 'patternProperties', '$defs', 'definitions', '$id',
  ].includes(key)));
  return { ...exposed, properties: { ...schema.properties as object, ...structuredClone(properties) } };
}

/** Only explicitly published parameters are interpreted as a schema. Never
 * infer variables from prose, example values, or executable WikiText. */
export function promptTool(wiki: WikiInstance['wiki'], tiddler: WikiTiddler, role: PromptRole): WikiPromptTool | undefined {
  const { title } = tiddler.fields;
  if (!title.trim()) return;
  const operation = role === 'Actions' ? 'wiki-run-action' : 'wiki-run-query';
  const declared = tiddler.fields.parameters !== undefined;
  let parameters: Record<string, unknown>;
  if (declared) {
    try {
      const text = tiddler.getFieldString('parameters', '');
      parameters = JSON.parse(text) as Record<string, unknown>;
      if (compiled.get(tiddler)?.text !== text) compiled.set(tiddler, { text, validate: compile(structuredClone(parameters)) });
    } catch {
      return;
    }
  } else {
    const { title: _title, ...actionProperties } = wikiOperations['wiki-run-action'].parameters.properties;
    const properties = role === 'DataSource' ? pagination : actionProperties;
    parameters = { type: 'object', properties: structuredClone(properties), additionalProperties: false };
  }
  const caption = tiddler.getFieldString('caption', '').trim();
  const description = tiddler.getFieldString('description', '').trim();
  const variableParameters = declared && role === 'DataSource' ? parameters : undefined;
  const instructions = variableParameters && pageControls(variableParameters).length < 2
    ? 'Declared offset or limit are plugin variables. To page separately use wiki-run-query {title, variables, offset, limit} with all plugin arguments in variables.'
    : !declared && role === 'Actions'
    ? 'Pass strings in variables. For notes if needed: tools.call("wiki-catalog", {operation:"read", title:source.tiddlerTitle}).'
    : '';
  return {
    name: wikiPromptToolName(role, title),
    source: wikiToolSource(wiki, title, role, tiddler),
    description: [[caption, description].filter(Boolean).join(' — ') || title, instructions].filter(Boolean).join('\n'),
    parameters: variableParameters ? queryParameters(variableParameters) : parameters,
    ...(variableParameters && { variableParameters }),
    operation,
    declared,
  };
}

export function assertWikiPromptInput(tool: WikiPromptTool, input: Record<string, unknown>, tiddler?: WikiTiddler): void {
  parsePromptInput(tool, input, tiddler);
}

export function parsePromptInput(tool: WikiPromptTool, input: Record<string, unknown>, tiddler?: WikiTiddler, direct = true) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Expected Wiki tool arguments');
  if (!tool.declared) {
    if (Object.hasOwn(input, 'title')) throw new TypeError('Wiki tool title is fixed');
    assertWikiOperationInput(tool.operation, { ...input, title: tool.source.tiddlerTitle });
    return { variables: input, paging: input };
  }
  const schema = tool.variableParameters ?? tool.parameters;
  const paging: Record<string, unknown> = {};
  if (direct && tool.operation === 'wiki-run-query') {
    input = { ...input };
    for (const key of pageControls(schema)) {
      if (Object.hasOwn(input, key)) paging[key] = input[key];
      delete input[key];
    }
    assertWikiOperationInput('wiki-run-query', { title: tool.source.tiddlerTitle, ...paging });
  }
  const validate = (tiddler && compiled.get(tiddler)?.validate) ?? compile(schema);
  if (!validate(input)) throw new TypeError(`Invalid Wiki tool arguments: ${validate.errors?.[0]?.message}`);
  for (const key of Object.keys(input)) {
    if (!key.trim() || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new TypeError('Invalid Wiki variable name');
  }
  return { variables: input, paging };
}
