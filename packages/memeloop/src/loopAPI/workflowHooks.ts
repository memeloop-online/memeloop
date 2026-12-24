import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { canonicalJsonString, type CanonicalJsonValue } from '../encoding/canonicalJson.js';
import { safeErrorMessageFromUnknown } from '../safeError.js';
import { waitForAbortable } from './agent-tool-loop/llmStream.js';

interface WorkflowContributionPoint {
  readonly mode: 'series' | 'waterfall' | 'bail';
  readonly input: Record<string, unknown>;
  readonly output: Record<string, unknown>;
  readonly onError: 'fail' | 'report';
}

/** The selected MJS module's `contributionPoints` export, keyed by e.g. `research.beforePublish@1`. */
export type WorkflowContributionPoints = Readonly<Record<string, WorkflowContributionPoint>>;

export interface WorkflowHookHandler {
  readonly id: string;
  readonly point: string;
  /** Host-bound local call or RPC. Decode pass as undefined and value as the actual result here. */
  readonly invoke: (input: CanonicalJsonValue, signal: AbortSignal) => unknown;
}

export interface WorkflowHookDiagnostic {
  readonly point: string;
  readonly handlerId: string;
  readonly stage: 'invoke' | 'output';
  readonly message: string;
}

/** Only this facade is exposed to the workflow as `ctx.hooks`. */
export interface WorkflowHooks {
  call(point: string, input: unknown): Promise<unknown>;
}

// As in toolScriptExecution, select the draft from $schema. Only initialize drafts actually in use.
const compilers = new Map<typeof Ajv, Ajv>();
const validators = new WeakMap<object, { json: string; validate: ValidateFunction }>();

function compileSchema(point: string, stage: 'input' | 'output', schema: Record<string, unknown>): ValidateFunction {
  try {
    const json = canonicalJsonString(schema);
    const cached = validators.get(schema);
    if (cached?.json === json) return cached.validate;
    const snapshot = JSON.parse(json) as Record<string, unknown>;
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || snapshot.$async) throw new TypeError();
    const draft = snapshot.$schema;
    const Compiler = draft === 'https://json-schema.org/draft/2020-12/schema' ? Ajv2020 : draft === 'https://json-schema.org/draft/2019-09/schema' ? Ajv2019 : Ajv;
    let compiler = compilers.get(Compiler);
    if (!compiler) {
      compiler = new Compiler({ strict: false, validateFormats: false, ownProperties: true, addUsedSchema: false });
      compilers.set(Compiler, compiler);
    }
    try {
      const validate = compiler.compile(snapshot);
      validators.set(schema, { json, validate });
      return validate;
    } finally {
      // Don't retain a workflow's schemas or expose its $id to another workflow.
      compiler.removeSchema();
    }
  } catch {
    throw new TypeError(`Invalid ${stage} schema for workflow hook ${point}`);
  }
}

function bindPoint(point: string, declaration: WorkflowContributionPoint, handlers?: WorkflowHookHandler[]) {
  if (
    !/^[^@\s]+@[1-9]\d*$/u.test(point) || !declaration ||
    !['series', 'waterfall', 'bail'].includes(declaration.mode) || !['fail', 'report'].includes(declaration.onError)
  ) {
    throw new TypeError(`Invalid workflow hook declaration: ${point}`);
  }
  if (!handlers) return { mode: declaration.mode };
  return {
    mode: declaration.mode,
    onError: declaration.onError,
    input: compileSchema(point, 'input', declaration.input),
    output: compileSchema(point, 'output', declaration.output),
    handlers,
  };
}

/** A local callback gets the same detached data as a remote one, even if it mutates and then fails. */
function checkedSnapshot(value: unknown, validate: ValidateFunction): () => CanonicalJsonValue {
  const json = canonicalJsonString(value);
  const read = () => JSON.parse(json) as CanonicalJsonValue;
  if (!validate(read())) {
    const error = validate.errors?.[0];
    throw new TypeError(`${error?.instancePath || '/'} ${error?.message ?? 'does not match schema'}`);
  }
  return read;
}

/** Bind one turn's declarations and host callbacks in the order supplied by the Wiki. */
export function createWorkflowHooks({
  contributionPoints,
  handlers = [],
  signal,
  onDiagnostic,
}: {
  contributionPoints: WorkflowContributionPoints;
  handlers?: readonly WorkflowHookHandler[];
  signal?: AbortSignal;
  onDiagnostic?: (diagnostic: WorkflowHookDiagnostic) => void;
}): WorkflowHooks {
  if (!contributionPoints || typeof contributionPoints !== 'object' || Array.isArray(contributionPoints)) {
    throw new TypeError('Invalid workflow contribution points');
  }
  const grouped = new Map<string, WorkflowHookHandler[]>();
  for (const { point, id, invoke } of handlers) {
    const list = grouped.get(point) ?? [];
    list.push({ point, id, invoke });
    grouped.set(point, list);
  }
  const points = new Map(Object.entries(contributionPoints).map(([point, spec]) => [point, bindPoint(point, spec, grouped.get(point))]));

  return {
    async call(point, input) {
      signal?.throwIfAborted();
      const hook = points.get(point);
      if (!hook) throw new TypeError(`Undeclared workflow hook: ${point}`);
      if (!hook.handlers) return hook.mode === 'waterfall' ? input : undefined;
      const activeSignal = signal ?? new AbortController().signal;
      let current: () => CanonicalJsonValue;
      try {
        current = checkedSnapshot(input, hook.input);
      } catch (error) {
        throw new TypeError(`Invalid input for workflow hook ${point}: ${safeErrorMessageFromUnknown(error)}`);
      }
      for (const [index, { id, invoke }] of hook.handlers.entries()) {
        let stage: WorkflowHookDiagnostic['stage'] = 'invoke';
        try {
          const pending = Promise.resolve().then(() => {
            activeSignal.throwIfAborted();
            return invoke(current(), activeSignal);
          });
          const result = await waitForAbortable(pending, activeSignal);
          activeSignal.throwIfAborted();
          if (result === undefined) continue;
          stage = 'output';
          const next = checkedSnapshot(result, hook.output);
          if (hook.mode === 'bail') return next();
          if (hook.mode === 'waterfall') {
            if (index + 1 < hook.handlers.length && !hook.input(next())) {
              throw new TypeError('Output does not match the next handler input schema');
            }
            current = next;
          }
        } catch (error) {
          activeSignal.throwIfAborted();
          const message = safeErrorMessageFromUnknown(error, { maxBytes: 512 });
          onDiagnostic?.({ point, handlerId: id, stage, message });
          activeSignal.throwIfAborted();
          if (hook.onError === 'fail') throw new Error(`Workflow hook ${point} (${id}, ${stage}): ${message}`);
        }
      }
      return hook.mode === 'waterfall' ? current() : undefined;
    },
  };
}
