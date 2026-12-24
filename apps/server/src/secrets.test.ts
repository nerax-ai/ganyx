import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { SecretBox } from './secrets';

test('secrets use randomized authenticated encryption bound to owner and connection', () => {
  const box = new SecretBox(randomBytes(32));
  const binding = { ownerId: 'alice', connectionId: 'provider-1' };
  const first = box.seal('test-key-not-a-real-secret', binding);
  const second = box.seal('test-key-not-a-real-secret', binding);
  assert.notEqual(first, second);
  assert.equal(first.includes('test-key-not-a-real-secret'), false);
  assert.equal(box.open(first, binding), 'test-key-not-a-real-secret');
  assert.throws(() => box.open(first, { ...binding, ownerId: 'bob' }), /invalid_secret/);
  assert.throws(() => box.open(first, { ...binding, connectionId: 'provider-2' }), /invalid_secret/);
  assert.throws(() => new SecretBox(randomBytes(32)).open(first, binding), /invalid_secret/);
  const bytes = Buffer.from(first.slice(3), 'base64url');
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  assert.throws(() => box.open(`v1.${bytes.toString('base64url')}`, binding), /invalid_secret/);
  for (const invalid of ['garbage', 'v2.aaa', 'v1.A', 'v1.']) {
    assert.throws(() => box.open(invalid, binding), /invalid_secret/);
  }
});

test('missing or malformed master keys are rejected', () => {
  assert.throws(() => new SecretBox(Buffer.alloc(0)), /invalid_master_key/);
  assert.throws(() => new SecretBox(Buffer.alloc(31)), /invalid_master_key/);
});
