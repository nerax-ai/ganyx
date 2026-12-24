import assert from 'node:assert/strict';
import { test } from 'node:test';
import { healthSchema, userSchema, updateAgentSchema, updateInstanceSchema, updateConnectionSchema, updateEnvironmentSchema, createToolConnectionSchema } from './index';

test('public contracts reject secret material and invented readiness', () => {
  assert.equal(userSchema.safeParse({ id: 'u1', username: 'alice', spaceId: 's1', passwordHash: 'private' }).success, false);
  assert.equal(healthSchema.safeParse({ service: 'ganyx', status: 'ok', stage: 'complete' }).success, false);
});

test('partial updates never apply creation defaults to omitted fields', () => {
  for (const schema of [updateAgentSchema, updateInstanceSchema, updateConnectionSchema, updateEnvironmentSchema]) {
    assert.deepEqual(schema.parse({ name: 'renamed' }), { name: 'renamed' });
    assert.equal(schema.safeParse({}).success, false);
  }
});

test('native secret dictionaries fit the encrypted envelope byte limit before persistence', () => {
  const base = {name:'cluster', kind:'kubernetes', origin:'https://cluster.example'};
  assert.equal(createToolConnectionSchema.safeParse({...base, secrets:{token:'test-token'}}).success, true);
  assert.equal(createToolConnectionSchema.safeParse({...base, secrets:{token:'é'.repeat(9000)}}).success, false);
});
