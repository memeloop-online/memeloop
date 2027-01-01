import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { toolSchemaToJsonSchema } from './schemaRegistry.js';

const validators = new WeakMap<object, ValidateFunction>();
const compilers = new Map<typeof Ajv, Ajv>();

/** Cache by the original registered schema, never the tool name, $id or a converted copy. */
export function validateToolParameters(schema: unknown, parameters: object): boolean {
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) return false;
  let validator = validators.get(schema);
  if (!validator) {
    const input = toolSchemaToJsonSchema(schema);
    if (input.$async) return false;
    const draft = input.$schema;
    const Compiler = draft === 'https://json-schema.org/draft/2020-12/schema' ? Ajv2020 : draft === 'https://json-schema.org/draft/2019-09/schema' ? Ajv2019 : Ajv;
    let compiler = compilers.get(Compiler);
    if (!compiler) {
      compiler = new Compiler({ strict: false, validateFormats: false, ownProperties: true, addUsedSchema: false });
      compilers.set(Compiler, compiler);
    }
    try {
      validator = compiler.compile(input);
      validators.set(schema, validator);
    } finally {
      // Ajv's own cache must not retain registrations or share their $ids.
      compiler.removeSchema();
    }
  }
  return validator(parameters);
}
