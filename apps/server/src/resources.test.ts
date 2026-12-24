import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createPlatform } from './platform';
import type { ResourceSpec } from '@ganyx/contracts';

const httpName = (value: ResourceSpec) => { assert.ok(value.kind === 'http'); return value.name; };

const spec = (name = 'status') => ({ kind: 'http', name, description: 'Read service status', baseURL: 'https://service.example/v1', path: 'status',
  method: 'GET', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, credentialRequired: true, sideEffects: 'read' });
const platform = () => createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5) });

test('available resource selection includes the callers own private published tools, not others private tools or drafts', async () => {
  const p = platform();
  try {
    const alice = await p.identity.createUser('alice', 'resource-test-password'), bob = await p.identity.createUser('bob', 'resource-test-password');
    const own = await p.resources.create(alice.id, {name:'own', spec:spec()});
    await p.resources.create(alice.id, {name:'draft', spec:spec()});
    await p.resources.publish(alice.id, own.id, 'private');
    assert.deepEqual(p.resources.page(alice.id, {scope:'discover'}).items.map(item => item.id), [own.id]);
    assert.deepEqual(p.resources.page(bob.id, {scope:'discover'}).items, []);
  } finally {await p.close();}
});

test('resources are private by default, publish immutable revisions, and rollback creates a new version without changing old versions', async () => {
  const p = platform();
  try {
    const alice = await p.identity.createUser('alice', 'resource-test-password');
    const bob = await p.identity.createUser('bob', 'resource-test-password');
    const draft = await p.resources.create(alice.id, { name: 'status', spec: spec() });
    assert.throws(() => p.resources.get(bob.id, draft.id), { code: 'not_found' });
    assert.throws(() => p.resources.revision(alice.id, draft.id, 1), { code: 'not_found' });
    const v1 = await p.resources.publish(alice.id, draft.id, 'public');
    await p.resources.update(alice.id, draft.id, { spec: spec('status_v2') });
    assert.equal(httpName(p.resources.get(bob.id, draft.id).spec), 'status', 'shared users cannot see unpublished changes');
    const v2 = await p.resources.publish(alice.id, draft.id, 'public');
    assert.equal(v2.revision, 2);
    assert.equal(httpName(p.resources.revision(bob.id, draft.id, 1).spec), 'status');
    const rolled = await p.resources.rollback(alice.id, draft.id, 1);
    assert.equal(rolled.revision, 3);
    assert.deepEqual(rolled.spec, v1.spec);
    assert.equal(httpName(p.resources.revision(alice.id, draft.id, 2).spec), 'status_v2');
    await assert.rejects(p.resources.update(bob.id, draft.id, { name: 'hijack' }), { code: 'not_found' });
    p.resources.revoke(alice.id, draft.id, 1);
    assert.throws(() => p.resources.resolve(bob.id, [{ id: draft.id, revision: 1 }], {}), { code: 'resource_revoked' });
    assert.equal(p.resources.resolve(bob.id, [{ id: draft.id, revision: 2 }], {}, { requireBindings: false }).length, 1);
  } finally { await p.close(); }
});

test('tool credentials are encrypted, caller-owned, destination-bound, and never part of a shared definition', async () => {
  const p = platform();
  try {
    const alice = await p.identity.createUser('alice', 'resource-test-password');
    const bob = await p.identity.createUser('bob', 'resource-test-password');
    const resource = await p.resources.create(alice.id, { name: 'status', spec: spec() });
    await p.resources.publish(alice.id, resource.id, 'public');
    const own = p.toolConnections.create(alice.id, { name: 'secret', origin: 'https://service.example', headers: { authorization: 'Bearer synthetic-tool-secret' } });
    assert.ok(!JSON.stringify(own).includes('synthetic-tool-secret'));
    const stored = p.db.prepare('SELECT * FROM tool_connections').all();
    assert.ok(!JSON.stringify(stored).includes('synthetic-tool-secret'));
    assert.throws(() => p.resources.resolve(bob.id, [{ id: resource.id, revision: 1 }], { [resource.id]: own.id }), { code: 'not_found' });
    assert.throws(() => p.resources.resolve(bob.id, [{ id: resource.id, revision: 1 }], {}), { code: 'resource_binding_required' });
    const foreign = p.toolConnections.create(bob.id, { name: 'foreign', origin: 'https://other.example', headers: { authorization: 'Bearer own-secret' } });
    assert.throws(() => p.resources.resolve(bob.id, [{ id: resource.id, revision: 1 }], { [resource.id]: foreign.id }), { code: 'tool_destination_mismatch' });
    assert.throws(() => p.toolConnections.create(bob.id, { name: 'unsafe', origin: 'https://service.example', headers: { host: 'other.example' } }));
    assert.throws(() => p.toolConnections.create(bob.id, { name: 'unsafe', origin: 'http://169.254.169.254', headers: { authorization: 'secret' } }));
    const headers = p.resources.resolve(alice.id, [{ id: resource.id, revision: 1 }], { [resource.id]: own.id })[0]!.binding!.headers;
    assert.equal(headers.authorization, 'Bearer synthetic-tool-secret');
    assert.ok(!JSON.stringify(p.resources.get(bob.id, resource.id)).includes('synthetic-tool-secret'));
  } finally { await p.close(); }
});

test('Runs pin resource versions and own bindings; publication does not cancel old work, revocation does', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5),
    executor: { async execute(request, emit) {
      emit({ type: 'resource_started', name: httpName(request.resources![0]!.spec), echo: request.resources![0]!.binding!.headers.authorization });
      return await new Promise<never>((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
    } } });
  try {
    const user = await p.identity.createUser('runner', 'resource-test-password');
    const resource = await p.resources.create(user.id, { name: 'status', spec: spec() });
    await p.resources.publish(user.id, resource.id, 'private');
    const definition = { instructions: 'Read status', inputSchema: { type: 'string' }, capabilities: [], resources: [{ id: resource.id, revision: 1 }] };
    const agent = p.agents.create(user.id, { name: 'status', description: '', definition });
    p.agents.publish(user.id, agent.id, 'private');
    const model = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', baseURL: 'https://model.example/v1', model: 'test', apiKey: 'synthetic-model-key', capabilities: ['tools'] });
    const key = p.toolConnections.create(user.id, { name: 'service', origin: 'https://service.example', headers: { authorization: 'Bearer synthetic-tool-key' } });
    const instance = p.instances.create(user.id, { name: 'default', agentId: agent.id, connectionId: model.id, resourceBindings: { [resource.id]: key.id } });
    const run = p.runs.create(user.id, { instanceId: instance.id, input: 'read' });
    await delay(10);
    assert.equal(p.runs.get(user.id, run.id).status, 'running');
    assert.equal(run.resources![0]!.revision, 1);
    assert.ok(!JSON.stringify(p.runs.events(user.id, run.id)).includes('synthetic-tool-key'));
    await p.resources.update(user.id, resource.id, { spec: spec('new_status') });
    await p.resources.publish(user.id, resource.id, 'private');
    assert.equal(p.runs.get(user.id, run.id).status, 'running');
    p.resources.revoke(user.id, resource.id, 1);
    const done = await p.runs.wait(user.id, run.id, 1000);
    assert.equal(done.status, 'cancelled');
    assert.equal(done.error?.code, 'resource_revoked');
    assert.throws(() => p.runs.create(user.id, { instanceId: instance.id, input: 'read' }), { code: 'resource_revoked' });
  } finally { await p.close(); }
});

test('rollback conflicts do not leave a partially published version, and tool resources imply model tool capability', async () => {
  const p = platform();
  try {
    const user = await p.identity.createUser('owner', 'resource-test-password');
    const resource = await p.resources.create(user.id, { name: 'original', spec: { ...spec(), credentialRequired: false } });
    await p.resources.publish(user.id, resource.id, 'private');
    await p.resources.update(user.id, resource.id, { name: 'renamed' });
    await p.resources.create(user.id, { name: 'original', spec: spec() });
    await assert.rejects(p.resources.rollback(user.id, resource.id, 1));
    assert.equal(p.resources.get(user.id, resource.id).publishedRevision, 1, 'failed rollback must not commit its publication');
    const agent = p.agents.create(user.id, { name: 'status', description: '', definition: { instructions: 'status', inputSchema: { type: 'string' }, capabilities: [], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(user.id, agent.id, 'private');
    const connection = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', baseURL: 'https://model.example/v1', model: 'text-only', apiKey: 'synthetic-key', capabilities: [] });
    assert.throws(() => p.instances.create(user.id, { name: 'bad', agentId: agent.id, connectionId: connection.id }), { code: 'incompatible_model' });
  } finally { await p.close(); }
});

test('credential rotation and private resource revocation cancel only related caller Runs', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5),
    executor: { execute(request) {
      return new Promise<never>((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
    } } });
  try {
    const alice = await p.identity.createUser('alice', 'resource-test-password'), bob = await p.identity.createUser('bob', 'resource-test-password');
    const resource = await p.resources.create(alice.id, { name: 'status', spec: spec() });
    await p.resources.publish(alice.id, resource.id, 'private');
    p.resources.grant(alice.id, resource.id, bob.id, true);
    const agent = p.agents.create(alice.id, { name: 'status', description: '', definition: { instructions: 'status', inputSchema: { type: 'string' }, capabilities: [], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(alice.id, agent.id, 'public');
    const start = (owner: string) => {
      const model = p.connections.create(owner, { name: 'model', protocol: 'openai-chat', baseURL: 'https://model.example/v1', model: 'test', apiKey: 'synthetic-model-key', capabilities: ['tools'] });
      const connection = p.toolConnections.create(owner, { name: 'service', origin: 'https://service.example', headers: { authorization: 'Bearer synthetic-first-key' } });
      const instance = p.instances.create(owner, { name: 'default', agentId: agent.id, connectionId: model.id, resourceBindings: { [resource.id]: connection.id } });
      return { connection, instance, run: p.runs.create(owner, { instanceId: instance.id, input: 'status' }) };
    };
    const own = start(alice.id), guest = start(bob.id);
    await delay(10);
    p.toolConnections.update(bob.id, guest.connection.id, { headers: { authorization: 'Bearer synthetic-rotated-key' } });
    assert.equal((await p.runs.wait(bob.id, guest.run.id, 1000)).status, 'cancelled');
    assert.equal(p.runs.get(alice.id, own.run.id).status, 'running');
    const next = p.runs.create(bob.id, { instanceId: guest.instance.id, input: 'again' });
    assert.equal(next.resources![0]!.bindingRevision, 2);
    await delay(10);
    p.resources.grant(alice.id, resource.id, bob.id, false);
    assert.equal((await p.runs.wait(bob.id, next.id, 1000)).status, 'cancelled');
    assert.equal(p.runs.get(alice.id, own.run.id).status, 'running');
    assert.throws(() => p.runs.create(bob.id, { instanceId: guest.instance.id, input: 'denied' }), { code: 'not_found' });
    await p.resources.update(alice.id, resource.id, { enabled: false });
    assert.equal((await p.runs.wait(alice.id, own.run.id, 1000)).status, 'cancelled');
  } finally { await p.close(); }
});

test('an Agent with conflicting tool names is rejected before publishing or admitting a Run', async () => {
  const p = platform();
  try {
    const user = await p.identity.createUser('owner', 'resource-test-password');
    const references: { id: string; revision: number }[] = [];
    for (const name of ['first', 'second']) {
      const resource = await p.resources.create(user.id, { name, spec: { ...spec('same_status'), credentialRequired: false } });
      await p.resources.publish(user.id, resource.id, 'private');
      references.push({ id: resource.id, revision: 1 });
    }
    assert.throws(() => p.agents.create(user.id, { name: 'conflict', description: '', definition: { instructions: 'status', inputSchema: { type: 'string' }, capabilities: [], resources: references } }), { code: 'duplicate_tool_name' });
  } finally { await p.close(); }
});
