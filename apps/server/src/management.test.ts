import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from './app';
import { createPlatform } from './platform';

test('management APIs page beyond 200 records, including equal timestamps, and filter Token permissions before paging', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5) });
  const app = createApp(p);
  const alice = await p.identity.createUser('management-alice', 'management-password-123');
  const bob = await p.identity.createUser('management-bob', 'management-password-123');
  const token = p.identity.createSession(alice.id).token, other = p.identity.createSession(bob.id).token;
  const call = (path: string, credential = token) => app.request(path, { headers: { authorization: `Bearer ${credential}` } });
  const ids: string[] = [];
  try {
    for (let index = 0; index < 205; index++) {
      const name = `item-${index}`;
      const agent = p.agents.create(alice.id, { name, description: '', definition: { instructions: 'answer', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
      p.agents.publish(alice.id, agent.id, 'public');
      ids.push(agent.id);
      const connection = p.connections.create(alice.id, { name, model: 'test', protocol: 'openai-chat', baseURL: 'https://model.example/v1', apiKey: 'synthetic-management-key', capabilities: [] });
      p.instances.create(alice.id, { name, agentId: agent.id, connectionId: connection.id });
      const application = p.tokens.create(alice.id, { name, agentIds: [agent.id], scopes: ['agents:read'] });
      p.tokens.revoke(alice.id, application.item.id);
    }
    for (const table of ['agents', 'connections', 'instances', 'api_tokens']) p.db.exec(`UPDATE ${table} SET created_at = 1`);
    for (const path of ['/v1/agents', '/v1/connections', '/v1/instances', '/v1/tokens']) {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const response = await call(`${path}?limit=33${cursor ? `&cursor=${cursor}` : ''}`);
        assert.equal(response.status, 200);
        const page = await response.json();
        assert.ok(page.items.length <= 33);
        for (const item of page.items) { assert.ok(!seen.has(item.id), `${path} repeated ${item.id}`); seen.add(item.id); }
        cursor = page.nextCursor;
      } while (cursor);
      assert.equal(seen.size, 205, path);
      assert.equal((await call(`${path}?cursor=malformed`)).status, 400);
      assert.equal((await call(`${path}?limit=101`)).status, 400);
      assert.deepEqual((await (await call(path, other)).json()).items, []);
    }
    const allowed = [ids[0]!, ids[100]!, ids[204]!];
    const restricted = p.tokens.create(alice.id, { name: 'restricted', agentIds: allowed, scopes: ['agents:read'] });
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const response = await call(`/v1/agents?scope=discover&limit=1${cursor ? `&cursor=${cursor}` : ''}`, restricted.token);
      assert.equal(response.status, 200);
      const page = await response.json();
      for (const item of page.items) { assert.ok(allowed.includes(item.id)); assert.deepEqual(item.allowedActions, ['view']); seen.add(item.id); }
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual([...seen].sort(), allowed.sort());
  } finally { await p.close(); }
});

test('management can rebind/default/archive instances and archive Agents without losing history or changing admitted revisions', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5), executor: {
    execute(request) { return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })); },
  } });
  try {
    const user = await p.identity.createUser('instance-manager', 'management-password-123');
    const other = await p.identity.createUser('instance-other', 'management-password-123');
    const token = p.identity.createSession(user.id).token, otherToken = p.identity.createSession(other.id).token;
    const app = createApp(p);
    const call = (path: string, method = 'GET', body?: unknown, credential = token) => app.request(path, { method,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const agent = p.agents.create(user.id, { name: 'managed', description: '', definition: { instructions: 'v1', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    p.agents.publish(user.id, agent.id, 'public');
    const connection = p.connections.create(user.id, { name: 'model', model: 'first', protocol: 'openai-chat', baseURL: 'https://model.example/v1', apiKey: 'synthetic-manager-key', capabilities: [] });
    const first = p.instances.create(user.id, { name: 'one', agentId: agent.id, connectionId: connection.id, isDefault: true });
    const second = p.instances.create(user.id, { name: 'two', agentId: agent.id, connectionId: connection.id });
    const one = p.runs.create(user.id, { instanceId: first.id, input: 'one' });
    const two = p.runs.create(user.id, { instanceId: second.id, input: 'two' });
    await new Promise(resolve => setImmediate(resolve));
    p.agents.update(user.id, agent.id, { definition: { instructions: 'v2', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    p.agents.publish(user.id, agent.id, 'public');
    assert.equal((await call(`/v1/instances/${first.id}`, 'PATCH', { revision: 2, isDefault: true }, otherToken)).status, 404);
    assert.equal((await call(`/v1/instances/${second.id}`, 'PATCH', { revision: 2, isDefault: true })).status, 200);
    assert.equal(p.instances.get(user.id, first.id).isDefault, false);
    assert.equal(p.instances.get(user.id, second.id).isDefault, true);
    assert.equal(p.runs.get(user.id, two.id).revision, 1, 'ordinary edits do not rewrite an admitted Run');
    assert.equal((await call(`/v1/instances/${first.id}`, 'PATCH', { archived: true })).status, 200);
    assert.equal((await p.runs.wait(user.id, one.id)).error?.code, 'instance_archived');
    assert.equal(p.runs.get(user.id, two.id).status, 'running');
    assert.equal((await (await call('/v1/instances')).json()).items.length, 1);
    assert.equal((await (await call('/v1/instances?includeArchived=true')).json()).items.length, 2);
    assert.equal((await call(`/v1/runs/${one.id}`)).status, 200, 'archive preserves caller history');
    assert.equal((await call(`/v1/agents/${agent.id}`, 'PATCH', { archived: true })).status, 200);
    assert.equal((await p.runs.wait(user.id, two.id)).error?.code, 'access_revoked');
    assert.equal((await (await call('/v1/agents?scope=discover', 'GET', undefined, otherToken)).json()).items.length, 0);
    assert.equal((await (await call('/v1/agents?includeArchived=true')).json()).items.length, 1);
    assert.equal((await call(`/v1/agents/${agent.id}`, 'PATCH', { archived: false })).status, 200);
    assert.equal((await call(`/v1/instances/${first.id}`, 'PATCH', { archived: false })).status, 200);
    assert.equal(p.instances.resolve(user.id, first.id).revision.revision, 1);
    assert.equal((await call(`/v1/instances/${first.id}`, 'PATCH', {})).status, 400);
  } finally { await p.close(); }
});

test('one connection update API validates config, versions execution changes, supports disable/enable, and keeps secrets private', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5), executor: {
    execute(request) { return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })); },
  } });
  try {
    const user = await p.identity.createUser('connection-manager', 'management-password-123');
    const app = createApp(p), token = p.identity.createSession(user.id).token;
    const agent = p.agents.create(user.id, { name: 'managed', description: '', definition: { instructions: 'answer', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    p.agents.publish(user.id, agent.id, 'private');
    const connection = p.connections.create(user.id, { name: 'old', model: 'first', protocol: 'openai-chat', baseURL: 'https://model.example/v1', apiKey: 'synthetic-old-manager-key', capabilities: [] });
    const instance = p.instances.create(user.id, { name: 'one', agentId: agent.id, connectionId: connection.id });
    const run = p.runs.create(user.id, { instanceId: instance.id, input: 'one' });
    await new Promise(resolve => setImmediate(resolve));
    const update = (body: unknown) => app.request(`/v1/connections/${connection.id}`, { method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const renamed = await update({ name: 'renamed' });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).credentialRevision, 1);
    assert.equal(p.runs.get(user.id, run.id).status, 'running');
    assert.equal((await update({ baseURL: 'http://127.0.0.1:80' })).status, 422);
    const changed = await update({ model: 'second', apiKey: 'synthetic-new-manager-key' });
    assert.equal(changed.status, 200);
    const value = await changed.json();
    assert.equal(value.credentialRevision, 2);
    assert.ok(!JSON.stringify(value).includes('synthetic-new-manager-key'));
    assert.equal((await p.runs.wait(user.id, run.id)).error?.code, 'credential_revoked');
    assert.throws(() => p.connections.resolve(user.id, connection.id, 1), { code: 'credential_revoked' });
    assert.equal((await update({ enabled: false })).status, 200);
    assert.throws(() => p.instances.resolve(user.id, instance.id), { code: 'connection_disabled' });
    assert.equal((await update({ enabled: true })).status, 200);
    const current = p.connections.get(user.id, connection.id);
    assert.equal(p.connections.resolve(user.id, connection.id, current.credentialRevision).apiKey, 'synthetic-new-manager-key');
    assert.equal((await update({})).status, 400);
  } finally { await p.close(); }
});

test('revision and grant management are paginated, authorized, and preserve immutable releases', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5) });
  try {
    const author = await p.identity.createUser('revision-author', 'management-password-123');
    const reader = await p.identity.createUser('revision-reader', 'management-password-123');
    const agent = p.agents.create(author.id, { name: 'versioned', description: '', definition: { instructions: 'first', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    for (let index = 0; index < 3; index++) p.agents.publish(author.id, agent.id, 'public');
    const app = createApp(p), token = p.identity.createSession(author.id).token, other = p.identity.createSession(reader.id).token;
    assert.equal((await app.request(`/v1/agents/${agent.id}/grants`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ username: reader.username, actions: ['view'] }) })).status, 204);
    const call = (path: string, credential = token) => app.request(path, { headers: { authorization: `Bearer ${credential}` } });
    const first = await call(`/v1/agents/${agent.id}/revisions?limit=2`);
    assert.equal(first.status, 200);
    const page = await first.json();
    assert.deepEqual(page.items.map((item: { revision: number }) => item.revision), [3, 2]);
    const last = await (await call(`/v1/agents/${agent.id}/revisions?limit=2&cursor=${page.nextCursor}`)).json();
    assert.deepEqual(last.items.map((item: { revision: number }) => item.revision), [1]);
    const grants = await call(`/v1/agents/${agent.id}/grants`);
    assert.equal(grants.status, 200);
    assert.deepEqual((await grants.json()).items, [{ userId: reader.id, username: reader.username, actions: ['view'] }]);
    assert.equal((await call(`/v1/agents/${agent.id}/grants`, other)).status, 403);
  } finally { await p.close(); }
});

test('discovery includes explicitly view-shared private Agents, without exposing drafts or use-only definitions', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5) });
  try {
    const author = await p.identity.createUser('shared-author', 'management-password-123');
    const caller = await p.identity.createUser('shared-caller', 'management-password-123');
    const agent = p.agents.create(author.id, { name: 'shared', description: 'Published description', definition: { instructions: 'published', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    p.agents.publish(author.id, agent.id, 'private');
    p.agents.update(author.id, agent.id, { description: 'PRIVATE draft description' });
    p.agents.grant(author.id, agent.id, caller.id, ['view', 'use']);
    const token = p.identity.createSession(caller.id).token;
    const call = () => createApp(p).request('/v1/agents?scope=discover', { headers: { authorization: `Bearer ${token}` } });
    let response = await call();
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].description, 'Published description');
    p.agents.grant(author.id, agent.id, caller.id, ['view', 'edit']);
    const forbiddenArchive = await createApp(p).request(`/v1/agents/${agent.id}`, { method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ archived: true }) });
    assert.equal(forbiddenArchive.status, 403, 'editing a definition does not grant lifecycle management');
    p.agents.grant(author.id, agent.id, caller.id, ['use']);
    response = await call();
    assert.deepEqual((await response.json()).items, []);
  } finally { await p.close(); }
});
