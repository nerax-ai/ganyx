import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import type { AgentDefinition } from '@ganyx/contracts';
import { ApiError } from './errors';

export function compileSchema(schema: Record<string, unknown>) {
  let encoded: string;
  try { encoded = JSON.stringify(schema); } catch { throw new ApiError('invalid_schema', 422, 'Schema must be JSON'); }
  if (Buffer.byteLength(encoded) > 64_000) throw new ApiError('invalid_schema', 422, 'Schema exceeds complexity limits');
  const values: unknown[] = [schema];
  let nodes = 0;
  while (values.length) {
    const value = values.pop();
    if (++nodes > 512) throw new ApiError('invalid_schema', 422, 'Schema exceeds complexity limits');
    if (value && typeof value === 'object') values.push(...Object.values(value));
  }
  const pending = [schema];
  while (pending.length) {
    const item = pending.pop()!;
    // Schemas are tenant-authored. Do not execute unbounded regexes or recursive/external references on the HTTP thread.
    if (['$ref', '$dynamicRef', '$recursiveRef', 'pattern', 'patternProperties'].some(key => key in item)) throw new ApiError('unsupported_schema', 422, 'Schema references and regular expressions are not supported');
    for (const key of ['properties', '$defs', 'definitions', 'dependencies', 'dependentSchemas']) {
      const children = item[key];
      if (children && typeof children === 'object' && !Array.isArray(children)) pending.push(...Object.values(children).filter(value => !!value && typeof value === 'object' && !Array.isArray(value)) as Record<string, unknown>[]);
    }
    for (const key of ['items', 'additionalItems', 'additionalProperties', 'contains', 'propertyNames', 'not', 'if', 'then', 'else']) {
      const child = item[key];
      if (child && typeof child === 'object' && !Array.isArray(child)) pending.push(child as Record<string, unknown>);
    }
    for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items']) {
      if (Array.isArray(item[key])) pending.push(...item[key].filter(value => !!value && typeof value === 'object') as Record<string, unknown>[]);
    }
  }
  try {
    const ajv = new Ajv({ allErrors: false, ownProperties: true, strict: true, strictRequired: false, allowUnionTypes: true });
    addFormats(ajv, { mode: 'fast' });
    return ajv.compile(schema);
  }
  catch { throw new ApiError('invalid_schema', 422, 'Schema is invalid or uses unsupported keywords'); }
}
export function validateDefinition(definition: AgentDefinition) {
  compileSchema(definition.inputSchema);
  if (definition.outputSchema) compileSchema(definition.outputSchema);
}
