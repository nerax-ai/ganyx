import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileSchema } from './validation';

test('tenant schemas cannot hide references or regexes in tuple items, dependencies or propertyNames', () => {
  for (const schema of [
    { type: 'array', items: [{ type: 'string', pattern: '(a+)+$' }], minItems: 1, maxItems: 1 },
    { type: 'object', dependencies: { trigger: { type: 'object', properties: { value: { type: 'string', pattern: '(a+)+$' } } } } },
    { type: 'object', propertyNames: { pattern: '(a+)+$' } },
    { type: 'array', items: [{ $ref: '#/definitions/recurse' }], minItems: 1, maxItems: 1, definitions: { recurse: {} } },
  ]) assert.throws(() => compileSchema(schema), { code: 'unsupported_schema' });
});

test('schema formats are validated rather than silently ignored, and all schema data is bounded', () => {
  const email = compileSchema({ type: 'string', format: 'email' });
  assert.equal(email('valid@example.com'), true);
  assert.equal(email('not-an-email'), false);
  assert.throws(() => compileSchema({ type: 'string', enum: Array.from({ length: 600 }, (_, i) => String(i)) }), { code: 'invalid_schema' });
});
