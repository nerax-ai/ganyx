import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from './app';
import { createPlatform } from './platform';

const origin = 'http://localhost';
const password = 'platform-test-password-123';
const body = (value: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(value) });

test('real login APIs issue revocable sessions, keep credentials private and reject cross-origin writes', async () => {
  const platform = createPlatform({ databasePath: ':memory:', masterKey: new Uint8Array(32).fill(7), publicOrigin: origin });
  const app = createApp(platform);
  try {
    const registered = await app.request('/v1/auth/register', body({ username: 'alice', password }));
    assert.equal(registered.status, 201);
    const registration = await registered.json();
    assert.equal(registration.user.username, 'alice');
    assert.equal(JSON.stringify(registration).includes(password), false);
    const login = await app.request('/v1/auth/login', body({ username: 'alice', password, mode: 'token' }));
    assert.equal(login.status, 200);
    const { token } = await login.json();
    assert.equal(typeof token, 'string');
    const authorization = `Bearer ${token}`;
    const me = await app.request('/v1/auth/me', { headers: { authorization } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).user.username, 'alice');
    assert.equal(JSON.stringify(await (await app.request('/v1/auth/me', { headers: { authorization } })).json()).includes(token), false);
    const unknown = await app.request('/v1/auth/login', body({ username: 'nobody', password, mode: 'token' }));
    const wrong = await app.request('/v1/auth/login', body({ username: 'alice', password: 'wrong', mode: 'token' }));
    assert.equal(unknown.status, 401);
    assert.deepEqual(await unknown.json(), await wrong.json());
    const denied = await app.request('/v1/auth/register', { ...body({ username: 'mallory', password }), headers: { 'content-type': 'application/json', origin: 'https://evil.example' } });
    assert.equal(denied.status, 403);
    assert.equal((await app.request('/v1/auth/logout', { method: 'POST', headers: { authorization } })).status, 204);
    assert.equal((await app.request('/v1/auth/me', { headers: { authorization } })).status, 401);
  } finally { await platform.close(); }
});

test('browser cookies are HttpOnly and unsafe cookie requests require same origin and a CSRF token', async () => {
  const platform = createPlatform({ databasePath: ':memory:', masterKey: new Uint8Array(32).fill(7), publicOrigin: origin });
  const app = createApp(platform);
  try {
    await app.request('/v1/auth/register', body({ username: 'alice', password }));
    const login = await app.request('/v1/auth/login', body({ username: 'alice', password }));
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    const { csrfToken, token } = await login.json();
    assert.equal(token, undefined);
    assert.equal(typeof csrfToken, 'string');
    const headers = { cookie: cookie.split(';')[0]!, origin };
    assert.equal((await app.request('/v1/auth/me', { headers })).status, 200);
    assert.equal((await app.request('/v1/auth/logout', { method: 'POST', headers })).status, 403);
    assert.equal((await app.request('/v1/auth/logout', { method: 'POST', headers: { ...headers, 'x-csrf-token': csrfToken } })).status, 204);
    assert.equal((await app.request('/v1/auth/me', { headers })).status, 401);
  } finally { await platform.close(); }
});

test('Agent definitions publish immutably and sharing does not share editing rights or private instances', async () => {
  const platform = createPlatform({ databasePath: ':memory:', masterKey: new Uint8Array(32).fill(7), publicOrigin: origin });
  const app = createApp(platform);
  const login = async (username: string) => {
    await app.request('/v1/auth/register', body({ username, password }));
    const response = await app.request('/v1/auth/login', body({ username, password, mode: 'token' }));
    return { authorization: `Bearer ${(await response.json()).token}`, 'content-type': 'application/json' };
  };
  try {
    const alice = await login('alice'), bob = await login('bob');
    const request = async (path: string, headers: Record<string, string>, method = 'GET', value?: unknown) => {
      const response = await app.request(path, { method, headers, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
      return { status: response.status, value: response.status === 204 ? null : await response.json() };
    };
    const created = await request('/v1/agents', alice, 'POST', { name: 'ops', description: 'Read-only operations', definition: { instructions: 'Inspect only.' } });
    assert.equal(created.status, 201);
    const id = created.value.id;
    assert.equal((await request(`/v1/agents/${id}`, bob)).status, 404);
    assert.deepEqual((await request('/v1/agents', bob)).value.items, []);
    const published = await request(`/v1/agents/${id}/publish`, alice, 'POST', { visibility: 'public' });
    assert.equal(published.status, 201);
    const revision = published.value.revision;
    assert.equal((await request('/v1/agents?scope=discover', bob)).value.items[0].id, id);
    assert.equal((await request(`/v1/agents/${id}`, bob)).status, 200);
    assert.equal((await request(`/v1/agents/${id}`, bob, 'PATCH', { description: 'not mine' })).status, 403);
    assert.equal((await request(`/v1/agents/${id}`, alice, 'PATCH', { definition: { instructions: 'New draft.' } })).status, 200);
    const original = await request(`/v1/agents/${id}/revisions/${revision}`, bob);
    assert.equal(original.value.definition.instructions, 'Inspect only.');
    const copied = await request(`/v1/agents/${id}/copy`, bob, 'POST', { name: 'my-ops' });
    assert.equal(copied.status, 201);
    assert.notEqual(copied.value.id, id);
    assert.equal(copied.value.visibility, 'private');
    assert.equal(copied.value.definition.instructions, 'Inspect only.');
    assert.equal((await request(`/v1/agents/${copied.value.id}`, alice)).status, 404);
  } finally { await platform.close(); }
});

test('HTTP connection and instance contracts never return API keys and OpenAPI describes the actual routes', async () => {
  const platform = createPlatform({ databasePath: ':memory:', masterKey: new Uint8Array(32).fill(7), publicOrigin: origin });
  const app = createApp(platform);
  try {
    await app.request('/v1/auth/register', body({ username: 'alice', password }));
    const login = await app.request('/v1/auth/login', body({ username: 'alice', password, mode: 'token' }));
    const headers = { authorization: `Bearer ${(await login.json()).token}`, 'content-type': 'application/json' };
    const connection = await app.request('/v1/connections', { method: 'POST', headers, body: JSON.stringify({ name: 'model', protocol: 'openai-chat', model: 'model', baseURL: 'https://example.com/v1', apiKey: 'private-synthetic-key' }) });
    assert.equal(connection.status, 201);
    assert.equal(JSON.stringify(await connection.json()).includes('private-synthetic-key'), false);
    const specResponse = await app.request('/openapi.json');
    assert.equal(specResponse.status, 200);
    const spec = await specResponse.json();
    assert.equal(spec.openapi, '3.1.0');
    assert.equal(spec.paths['/v1/connections'].post.operationId, 'createConnection');
    assert.equal(spec.paths['/v1/instances'].post.operationId, 'createInstance');
    assert.equal(spec.paths['/v1/agents/{id}'].patch.operationId, 'updateAgent');
    assert.equal(spec.paths['/v1/connections'].post.requestBody.content['application/json'].schema.properties.apiKey.writeOnly, true);
    assert.equal(spec.paths['/v1/connections'].post.responses['201'].content['application/json'].schema.$ref, '#/components/schemas/Connection');
    assert.equal(spec.components.schemas.Connection.properties.apiKey, undefined);
  } finally { await platform.close(); }
});
