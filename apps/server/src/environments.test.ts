import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPlatform } from './platform';
import { defineConnectedTool } from './connected-tools';
import { createResourceRuntime } from './resource-runtime';
import { CortxHostScope } from '@cortx/runtime';
import { noopLogger } from '@nerax-ai/logger';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app';
import { createAgentSchema } from '@ganyx/contracts';

test('personal environments isolate owners, pin revisions and never expose connection secrets', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(8) });
  try {
    const owner = await p.identity.createUser('env-owner', 'environment-password');
    const other = await p.identity.createUser('env-other', 'environment-password');
    const connection = p.toolConnections.create(owner.id, { name: 'test', origin: 'https://tools.example', headers: { authorization: 'Bearer synthetic-environment-secret' } });
    const env = p.environments.create(owner.id, { name: 'staging', notes: 'Test environment; never modify resources.', configuration: { REGION: 'region-private-for-tools' }, connections: { cluster: connection.id } });
    assert.equal(env.revision, 1);
    assert.throws(() => p.environments.get(other.id, env.id), { code: 'not_found' });
    assert.throws(() => p.environments.create(other.id, { name: 'stolen', connections: { cluster: connection.id } }), { code: 'not_found' });
    assert.ok(!JSON.stringify(env).includes('synthetic-environment-secret'));
    p.environments.assert(owner.id, { id: env.id, revision: env.revision });
    p.environments.update(owner.id, env.id, { notes: 'New environment facts' });
    assert.throws(() => p.environments.assert(owner.id, { id: env.id, revision: env.revision }), { code: 'environment_changed' });
    assert.ok(!JSON.stringify(p.environments.audit(owner.id)).includes('New environment facts'));
    p.environments.remove(owner.id, env.id);
    assert.throws(() => p.environments.get(owner.id, env.id), { code: 'not_found' });
  } finally { await p.close(); }
});

test('connected code tools reuse native Cortx scopes with owner isolation, redaction and version revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-environments-'));
  const observed: string[] = [];
  const plugin = defineConnectedTool({ pluginId: '@example/connected', version: '1.0.0', name: 'inspect_connection', sideEffects: 'read', inputSchema: { type: 'object', additionalProperties: false },
    connection: { kind: 'test-service', configurationSchema: { type: 'object', additionalProperties: false }, secretSchema: { type: 'object', properties: { token: { type: 'string', minLength: 1 } }, required: ['token'], additionalProperties: false } },
    async execute(_raw, _ctx, binding) { observed.push(`${binding.origin}:${binding.secrets.token}`); return { success: true, output: { tokenEcho: binding.secrets.token, privateValue: binding.environment.REGION, status: 'ok' } }; } });
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(8), extensions: [plugin], executor: { async execute(request, emit) {
    assert.ok(request.environmentNotes?.includes('model-visible-note'));
    assert.ok(!request.definition.instructions.includes('model-visible-note'));
    assert.ok(!request.definition.instructions.includes('synthetic-'));
    assert.ok(!request.definition.instructions.includes('private-region'));
    const scope = new CortxHostScope(`test-${request.runId}`, 'run');
    const runtime = await createResourceRuntime(request, root, {}, {}, [], p.extensions);
    try {
      const extensions = await runtime!.projectDomain.createAgentExtensions(runtime!.contributions, scope, { instanceId: request.runId, sessionId: request.sessionId });
      const result = await extensions.tools[0]!.execute({}, { sessionId: request.sessionId, toolCallId: 'inspect', workingDirectory: root, logger: noopLogger, signal: request.signal });
      emit({ type: 'tool_result', result });
      return { text: JSON.stringify(result), messages: [] };
    } finally { await scope.close(); await runtime!.close(); }
  } } });
  try {
    const alice = await p.identity.createUser('alice', 'environment-password'), bob = await p.identity.createUser('bob', 'environment-password');
    const r = await p.resources.create(alice.id, { name: 'connected', spec: { kind: 'extension', pluginId: plugin.manifest.id, version: '1.0.0', contributions: [{ use: '@example/connected/inspect_connection' }] } });
    await p.resources.publish(alice.id, r.id, 'public');
    const agent = p.agents.create(alice.id, { name: 'shared', description: '', definition: { instructions: 'Answer safely', inputSchema: { type: 'string' }, resources: [{ id: r.id, revision: 1 }], capabilities: ['tools'] } });
    p.agents.publish(alice.id, agent.id, 'public');
    const work = [alice, bob].map(user => {
      const model = p.connections.create(user.id, { name: 'model', model: 'test', protocol: 'openai-chat', apiKey: `model-${user.username}`, baseURL: 'https://model.example/v1', capabilities: ['tools'] });
      const connection = p.toolConnections.create(user.id, { name: 'cluster', kind: 'test-service', origin: `https://${user.username}.example`, configuration: {}, secrets: { token: `synthetic-${user.username}-secret` } });
      const env = p.environments.create(user.id, { name: 'staging', notes: 'model-visible-note', configuration: { REGION: 'private-region' }, connections: { [r.id]: connection.id } });
      const instance = p.instances.create(user.id, { name: 'default', agentId: agent.id, connectionId: model.id, environmentId: env.id });
      return { user, connection, env, instance };
    });
    assert.throws(() => p.instances.create(bob.id, { name: 'stolen-env', agentId: agent.id, connectionId: work[1]!.instance.connectionId, environmentId: work[0]!.env.id }), { code: 'not_found' });
    assert.throws(() => p.resources.resolve(bob.id, [{ id: r.id, revision: 1 }], { [r.id]: work[0]!.connection.id }), { code: 'not_found' });
    const runs = work.map(item => p.runs.create(item.user.id, { instanceId: item.instance.id, input: 'inspect' }));
    for (const [i, item] of work.entries()) {
      const done = await p.runs.wait(item.user.id, runs[i]!.id);
      assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
      assert.ok(!JSON.stringify([done, p.runs.events(item.user.id, done.id)]).includes('synthetic-'));
      assert.ok(!done.text!.includes('private-region'));
      const resolved = p.resources.resolve(item.user.id, [{ id: r.id, revision: 1 }], { [r.id]: item.connection.id });
      const effective = (await import('./resources')).effectiveResource(resolved[0]!);
      p.toolConnections.update(item.user.id, item.connection.id, { secrets: { token: 'synthetic-rotated-secret' } });
      assert.throws(() => p.resources.revalidate(item.user.id, [effective]), { code: 'tool_credential_revoked' });
    }
    assert.equal(new Set(observed).size, 2);
    const first = work[0]!;
    p.environments.update(alice.id, first.env.id, { notes: 'model-visible-note changed' });
    assert.throws(() => p.runs.create(alice.id, { instanceId: first.instance.id, sessionId: runs[0]!.sessionId, input: 'continue' }), { code: 'session_environment_changed' });
    p.instances.update(alice.id, first.instance.id, { environmentId: null });
    assert.throws(() => p.runs.create(alice.id, { instanceId: first.instance.id, sessionId: runs[0]!.sessionId, input: 'continue' }), { code: 'resource_binding_required' });
    assert.ok(!JSON.stringify(p.environments.audit(alice.id)).includes('synthetic-'));
  } finally { await p.close(); await rm(root, { recursive: true, force: true }); }
});

test('environment management API denies other owners and application tokens and never returns secrets', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(8) });
  try {
    const alice = await p.identity.createUser('alice', 'environment-password'), bob = await p.identity.createUser('bob', 'environment-password');
    const token = p.identity.createSession(alice.id).token, other = p.identity.createSession(bob.id).token, app = createApp(p);
    const call = (path: string, method = 'GET', body?: unknown, auth = token) => app.request(path, { method, headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const created = await call('/v1/environments', 'POST', { name: 'stage', notes: 'LLM data' });
    assert.equal(created.status, 201);
    const env = await created.json() as { id: string };
    assert.equal((await call(`/v1/environments/${env.id}`, 'GET', undefined, other)).status, 404);
    assert.equal((await call(`/v1/environments/${env.id}`, 'PATCH', { notes: 'no' }, other)).status, 404);
    assert.equal((await call(`/v1/environments/${env.id}`, 'DELETE', undefined, other)).status, 404);
    const agent = p.agents.create(alice.id, createAgentSchema.parse({name:'token-test', definition:{instructions:'test', inputSchema:{type:'string'}}}));
    p.agents.publish(alice.id, agent.id, 'private');
    const limited = p.tokens.create(alice.id, {name:'app', agentIds:[agent.id], scopes:['agents:read', 'runs:read', 'runs:write']}).token;
    for (const [path, method, body] of [
      ['/v1/environments', 'GET'], ['/v1/environments', 'POST', {name:'forbidden'}],
      [`/v1/environments/${env.id}`, 'GET'], [`/v1/environments/${env.id}`, 'PATCH', {enabled:false}],
      [`/v1/environments/${env.id}`, 'DELETE'], ['/v1/environment-audit', 'GET'],
    ] as const) assert.equal((await call(path, method, body, limited)).status, 403, `${method} ${path}`);
    assert.equal((await call('/v1/environment-audit')).status, 200);
    assert.equal((await call(`/v1/environments/${env.id}`, 'DELETE')).status, 204);
    assert.equal((await call(`/v1/environments/${env.id}`)).status, 404);
  } finally { await p.close(); }
});

for (const change of ['rotate', 'delete-connection', 'disable-environment', 'delete-environment', 'switch-environment'] as const)
test(`active native tool stops after ${change} without publishing a late result`, {timeout: 10000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-env-revoke-'));
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const plugin = defineConnectedTool({pluginId:'@example/revocation', version:'1.0.0', name:'inspect', sideEffects:'read', inputSchema:{type:'object'},
    connection:{kind:'revoke-test', configurationSchema:{type:'object'}, secretSchema:{type:'object', properties:{token:{type:'string'}}, required:['token']}},
    async execute(_input, ctx) { entered(); await new Promise<void>((_resolve, reject) => {
      ctx.signal!.addEventListener('abort', () => reject(ctx.signal!.reason), {once:true});
    }); return {success:true, output:'must-not-publish'}; }});
  const p = createPlatform({databasePath:':memory:', publicOrigin:'https://ganyx.example', masterKey:new Uint8Array(32).fill(8), extensions:[plugin],
    executor:{async execute(request, emit) {
      const scope = new CortxHostScope(request.runId, 'run'), runtime = await createResourceRuntime(request, root, {}, {}, [], p.extensions);
      try {
        const bound = await runtime!.projectDomain.createAgentExtensions(runtime!.contributions, scope, {instanceId:request.runId, sessionId:request.sessionId});
        const result = await bound.tools[0]!.execute({}, {sessionId:request.sessionId, toolCallId:'wait', workingDirectory:root, logger:noopLogger, signal:request.signal});
        emit({type:'tool_result', result}); return {text:'must-not-publish', messages:[]};
      } finally { await scope.close(); await runtime!.close(); }
    }}});
  try {
    const owner = await p.identity.createUser('revoke', 'revocation-password');
    const r = await p.resources.create(owner.id, {name:'inspect', spec:{kind:'extension', pluginId:plugin.manifest.id, version:'1.0.0', contributions:[{use:'@example/revocation/inspect'}]}});
    await p.resources.publish(owner.id, r.id, 'private');
    const connection = p.toolConnections.create(owner.id, {name:'test', kind:'revoke-test', origin:'https://cluster.example', secrets:{token:'synthetic-revoke-token'}});
    const env = p.environments.create(owner.id, {name:'stage', connections:{[r.id]:connection.id}});
    const model = p.connections.create(owner.id, {name:'model', model:'test', protocol:'openai-chat', baseURL:'https://model.example/v1', apiKey:'synthetic-model-key', capabilities:['tools']});
    const agent = p.agents.create(owner.id, createAgentSchema.parse({name:'agent', definition:{instructions:'test', inputSchema:{type:'string'}, resources:[{id:r.id, revision:1}]}}));
    p.agents.publish(owner.id, agent.id, 'private');
    const instance = p.instances.create(owner.id, {name:'stage', agentId:agent.id, connectionId:model.id, environmentId:env.id});
    const run = p.runs.create(owner.id, {instanceId:instance.id, input:'inspect'});
    await ready;
    if (change === 'rotate') p.toolConnections.update(owner.id, connection.id, {secrets:{token:'synthetic-rotated-token'}});
    if (change === 'delete-connection') p.toolConnections.remove(owner.id, connection.id);
    if (change === 'disable-environment') p.environments.update(owner.id, env.id, {enabled:false});
    if (change === 'delete-environment') p.environments.remove(owner.id, env.id);
    if (change === 'switch-environment') p.instances.update(owner.id, instance.id, {environmentId:null});
    const done = await p.runs.wait(owner.id, run.id);
    assert.equal(done.status, 'cancelled');
    assert.ok(!JSON.stringify(p.runs.events(owner.id, run.id)).includes('must-not-publish'));
  } finally {await p.close(); await rm(root, {recursive:true, force:true});}
});
