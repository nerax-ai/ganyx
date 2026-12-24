import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from './app';

test('health reports foundation honestly and unknown APIs fail closed', async () => {
  const app = createApp();
  const health = await app.request(new Request('http://localhost/health'));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { service: 'ganyx', status: 'ok', stage: 'foundation' });
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  const unsupported = await app.request(new Request('http://localhost/v1/runs', { method: 'POST' }));
  assert.equal(unsupported.status, 404);
  assert.deepEqual(await unsupported.json(), { error: { code: 'not_found', message: 'Endpoint not found or not yet available' } });
  assert.equal((await app.request(new Request('http://localhost/health', { method: 'POST' }))).status, 404);
});

test('unexpected errors do not expose internal details', async () => {
  const app = createApp();
  app.get('/_test/error', () => { throw new Error('internal-credential-detail'); });
  const response = await app.request('http://localhost/_test/error');
  assert.equal(response.status, 500);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { error: { code: 'internal_error', message: 'Request processing failed' } });
});
