import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createPlatform } from './platform';
import { createKubernetesExtensions } from './extensions/kubernetes';
import { connectedDefinition } from './connected-tools';
import { noopLogger } from '@nerax-ai/logger';
import { IdentityStore } from './identity';
import { SecretBox } from './secrets';
import { gitHttpsFixture } from '../../../tests/fixtures/git-https';
import { pinTarget } from './network';
import { fetch as secureFetch } from 'undici';

test('optional K8s tools use fixed GET, namespace allowlists, bounded redacted output and actual caller-owned Cortx model requests', { timeout: 15000 }, async t => {
  const requests: unknown[] = [], clusterCalls: { path: string; method: string; authorization?: string }[] = [];
  const server = createServer((request, response) => { void (async () => {
    if (request.url!.startsWith('/v1/')) {
      let raw = ''; for await (const part of request) raw += part;
      const body = JSON.parse(raw); requests.push(body);
      const tool = body.messages.find((message: { role: string }) => message.role === 'tool');
      const delta = tool ? { content: tool.content } : { tool_calls: [{ index: 0, id: 'inspect-pods', type: 'function', function: { name: 'k8s_resources', arguments: '{"resource":"pods","namespace":"default"}' } }] };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'answer', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ id: 'answer', model: 'fixture', choices: [{ delta: {}, finish_reason: tool ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
      return;
    }
    clusterCalls.push({ path: request.url!, method: request.method!, authorization: request.headers.authorization });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ items: [{ metadata: { name: 'pod-one', annotations: { secret: 'hidden' } }, spec: { containers: [{ env: [{ name: 'TOKEN', value: 'must-not-reach-model' }] }] }, status: { phase: 'Running' } }], echo: request.headers.authorization }));
  })().catch(error => response.destroy(error)); }).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(async () => { if (server.listening) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } });
  const origin = `http://127.0.0.1:${address.port}`, network = { allowedPrivateOrigins: [origin] };
  const extensions = createKubernetesExtensions(network), root = await mkdtemp(join(tmpdir(), 'ganyx-k8s-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(8), network, workspaceRoot: root, extensions });
  try {
    const owner = await p.identity.createUser('ops', 'kubernetes-password');
    const refs = [] as { id: string; revision: number }[];
    for (const plugin of extensions) {
      const resource = await p.resources.create(owner.id, { name: plugin.manifest.name, spec: { kind: 'extension', pluginId: plugin.manifest.id, version: plugin.manifest.version, contributions: [{ use: `${plugin.manifest.id}/${plugin.manifest.name}` }] } });
      await p.resources.publish(owner.id, resource.id, 'private'); refs.push({ id: resource.id, revision: 1 });
    }
    const cluster = p.toolConnections.create(owner.id, { name: 'staging', kind: 'kubernetes', origin, configuration: { namespaces: 'default' }, secrets: { token: 'synthetic-k8s-private-token' } });
    assert.ok(!JSON.stringify(cluster).includes('synthetic-k8s-private-token'));
    assert.ok(!JSON.stringify(p.db.prepare('SELECT envelope FROM tool_connections WHERE id = ?').get(cluster.id)).includes('synthetic-k8s-private-token'));
    const env = p.environments.create(owner.id, { name: 'stage', notes: 'stage model-visible notes', configuration: { PRIVATE_TEXT: 'tool-only-private-text' }, connections: Object.fromEntries(refs.map(ref => [ref.id, cluster.id])) });
    const agent = p.agents.create(owner.id, { name: 'ops', description: '', definition: { instructions: 'Only inspect.', inputSchema: { type: 'string' }, resources: refs, capabilities: ['tools'] } });
    p.agents.publish(owner.id, agent.id, 'private');
    const model = p.connections.create(owner.id, { name: 'model', protocol: 'openai-chat', model: 'fixture', baseURL: origin + '/v1', apiKey: 'synthetic-model-key', capabilities: ['tools'] });
    const instance = p.instances.create(owner.id, { name: 'staging', agentId: agent.id, connectionId: model.id, environmentId: env.id });
    const run = p.runs.create(owner.id, { instanceId: instance.id, input: 'list pods' });
    const done = await p.runs.wait(owner.id, run.id, 5000);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
    assert.equal(clusterCalls.length, 1);
    assert.deepEqual(clusterCalls[0], { path: '/api/v1/namespaces/default/pods?limit=25', method: 'GET', authorization: 'Bearer synthetic-k8s-private-token' });
    const visible = JSON.stringify([requests, done, p.runs.events(owner.id, run.id)]);
    assert.ok(visible.includes('pod-one')); assert.ok(visible.includes('stage model-visible notes'));
    for (const secret of ['synthetic-k8s-private-token', 'synthetic-model-key', 'must-not-reach-model', 'tool-only-private-text']) assert.ok(!visible.includes(secret), secret);
    const tool = connectedDefinition(extensions[0]!)!;
    const ctx = { sessionId: 'test', toolCallId: 'negative', workingDirectory: root, logger: noopLogger };
    const binding = { origin, configuration: { namespaces: 'default' }, secrets: { token: 'synthetic-k8s-private-token' }, environment: {} };
    for (const raw of [{ resource: 'secrets', namespace: 'default' }, { resource: 'pods', namespace: 'kube-system' }, { resource: 'pods', namespace: 'default', name: '../../secrets' }, { resource: 'pods', namespace: 'default', method: 'DELETE' }, { resource: 'pods', namespace: 'default', url: 'http://elsewhere' }]) await assert.rejects(tool.execute(raw, ctx, binding));
    assert.equal(clusterCalls.length, 1, 'rejected operations perform no network call');
    const resolved = p.resources.resolve(owner.id, refs, Object.fromEntries(refs.map(ref => [ref.id, cluster.id])));
    const effective = resolved.map((await import('./resources')).effectiveResource);
    p.toolConnections.remove(owner.id, cluster.id);
    assert.throws(() => p.resources.revalidate(owner.id, effective));
    assert.throws(() => p.runs.create(owner.id, { instanceId: instance.id, input: 'again' }));
  } finally { await p.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
});

test('additive environment migration preserves an earlier database, encrypted headers, users and legacy HTTP compatibility', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-environment-migration-')), file = join(root, 'ganyx.sqlite');
  try {
    const db = new Database(file);
    db.exec(await readFile(new URL('../../../migration/platform/before/001_platform_schema.sql', import.meta.url), 'utf8'));
    const identity = new IdentityStore(db), user = await identity.createUser('existing', 'migration-test-password');
    const headers = {authorization:'Bearer synthetic-legacy-token'}, id = 'legacy-connection';
    const envelope = new SecretBox(new Uint8Array(32).fill(8)).seal(JSON.stringify(headers), {ownerId:user.id, connectionId:`tool:${id}:1`});
    db.prepare('INSERT INTO tool_connections (id, owner_id, name, origin, envelope, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)').run(id, user.id, 'legacy', 'https://service.example', envelope, Date.now(), Date.now());
    assert.equal(db.pragma('user_version', {simple:true}), 1); db.close();
    let p = createPlatform({ databasePath: file, publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(8) });
    assert.equal((await p.identity.authenticate('existing', 'migration-test-password'))!.id, user.id);
    assert.deepEqual(p.db.prepare('SELECT envelope FROM tool_connections WHERE id = ?').get(id), {envelope});
    await p.close();
    p = createPlatform({ databasePath: file, publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(8) });
    try { assert.equal(p.db.pragma('user_version', { simple: true }), 5); assert.equal(p.toolConnections.resolve(user.id, id, 'https://service.example').headers.authorization, 'Bearer synthetic-legacy-token'); assert.equal(p.environments.page(user.id).items.length, 0); }
    finally { await p.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('incompatible v1 development schema is rejected before additive environment tables are created', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-old-schema-')), file = join(root, 'old.sqlite');
  try {
    const db = new Database(file); db.exec('CREATE TABLE users (id TEXT); PRAGMA user_version=1'); db.close();
    assert.throws(() => createPlatform({databasePath:file, publicOrigin:'https://ganyx.example', masterKey:new Uint8Array(32).fill(8)}));
    const inspect = new Database(file);
    try { assert.equal(inspect.pragma('user_version', {simple:true}), 1); assert.deepEqual(inspect.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all(), [{name:'users'}]); }
    finally {inspect.close();}
  } finally {await rm(root, {recursive:true, force:true});}
});

test('pinned native transport accepts only the configured cluster CA and retains TLS verification', {timeout:15000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-cluster-tls-'));
  const fixture = await gitHttpsFixture(root);
  try {
    const network = {allowedPrivateOrigins:[fixture.origin]};
    const unknown = await pinTarget(fixture.origin, network);
    try {await assert.rejects(secureFetch(unknown.url('version'), {dispatcher:unknown.dispatcher, signal:AbortSignal.timeout(3000)}));}
    finally {await unknown.close();}
    assert.equal(fixture.requests.length, 0, 'untrusted TLS cannot reach the HTTP handler');
    const trusted = await pinTarget(fixture.origin, network, undefined, undefined, await readFile(fixture.caFile, 'utf8'));
    try {const response = await secureFetch(trusted.url('version'), {dispatcher:trusted.dispatcher, signal:AbortSignal.timeout(3000)}); assert.equal(response.status, 401); await response.body?.cancel();}
    finally {await trusted.close();}
    assert.equal(fixture.requests.length, 1, 'configured CA establishes the pinned TLS connection');
  } finally {await fixture.close(); await rm(root, {recursive:true, force:true});}
});
