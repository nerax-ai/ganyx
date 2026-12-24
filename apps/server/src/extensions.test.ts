import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_TOOL, AGENT_SYSTEM_TRANSFORM, AGENT_MESSAGES_TRANSFORM, AGENT_EVENT_OBSERVER, AGENT_LIFECYCLE,
  defineCortxPlugin, defineContributionBinding } from '@cortx/sdk';
import { createPlatform } from './platform';
import { defineCodeTool, defineExtensionResource } from './resource-authoring';
import { createServiceToken, defineEvent } from '@nerax-ai/plugin';
import { CortxHostScope } from '@cortx/runtime';
import { createResourceRuntime } from './resource-runtime';
import { noopLogger } from '@nerax-ai/logger';
import { ExtensionCatalog } from './extensions';

const options = { databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(4) };
const reference = (version = '1.0.0', contributions: { use: string; options: Record<string, unknown> }[] = [{ use: '@example/native/identity', options: { prefix: 'selected' } }]) =>
  ({ kind: 'extension' as const, pluginId: '@example/native', version, contributions });

function extension(state: { starts: number; closes: number; scopes: string[]; events: number }, version = '1.0.0') {
  return defineCortxPlugin({
    manifest: { manifestVersion: 1, id: '@example/native', name: 'Native example', version, runtime: { main: 'inline' }, contributes: {
      [AGENT_TOOL]: [{ id: 'identity', executable: true, schema: { fields: [{ name: 'prefix', type: 'string', required: true }] } }],
      [AGENT_SYSTEM_TRANSFORM]: [{ id: 'system', executable: true }],
      [AGENT_MESSAGES_TRANSFORM]: [{ id: 'messages', executable: true }],
      [AGENT_EVENT_OBSERVER]: [{ id: 'observer', executable: true }],
      [AGENT_LIFECYCLE]: [{ id: 'lifecycle', executable: true }],
    } },
    async setup(ctx) {
      state.starts++;
      assert.equal(await ctx.storage.get('marker'), undefined, 'native plugin storage is not shared across Runs');
      await ctx.storage.set('marker', 'owned');
      ctx.bind(defineContributionBinding(AGENT_TOOL, 'identity', (settings, host) => {
        state.scopes.push(host.sessionId!);
        host.defer(() => { state.closes++; });
        return { name: 'echo_identity', description: 'Read this Run identity', sideEffects: 'read',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { return { output: `${version}:${settings.prefix}:${host.sessionId}`, success: true }; } };
      }));
      ctx.bind(defineContributionBinding(AGENT_SYSTEM_TRANSFORM, 'system', () => ({ transformSystem: ({ system }) => ({ system: system + '\nNATIVE_SYSTEM' }) })));
      ctx.bind(defineContributionBinding(AGENT_MESSAGES_TRANSFORM, 'messages', () => ({ transformMessages: ({ messages }) => ({ messages }) })));
      ctx.bind(defineContributionBinding(AGENT_EVENT_OBSERVER, 'observer', () => ({ onAgentEvent() { state.events++; } })));
      ctx.bind(defineContributionBinding(AGENT_LIFECYCLE, 'lifecycle', () => ({ beforeModelRequest() { return { action: 'allow' }; } })));
    },
  });
}
const state = () => ({ starts: 0, closes: 0, scopes: [] as string[], events: 0 });

test('native catalog rejects identity collisions, secret configuration and unsupported contribution types', () => {
  const observed = state(), plugin = extension(observed);
  assert.throws(() => new ExtensionCatalog([plugin, plugin]), /duplicate/);
  assert.throws(() => new ExtensionCatalog([{ ...plugin, manifest: { ...plugin.manifest, id: '@ganyx/internal' } }]), /invalid/);
  const advanced = { ...plugin, manifest: { ...plugin.manifest, contributes: { ...plugin.manifest.contributes,
    'runtime.command': [{ id: 'command', executable: true }], 'tui.extension': [{ id: 'terminal-ui', executable: true }] } } };
  const catalog = new ExtensionCatalog([advanced]);
  assert.ok(JSON.stringify(catalog.list()).includes('runtime.command'));
  assert.ok(!JSON.stringify(catalog.list()).includes('tui.extension'));
  assert.equal(catalog.resolve({ ...reference(), configuration: {}, contributions: [{ use: '@example/native/command', options: {} }] }).selections[0]!.type, 'runtime.command');
  assert.throws(() => catalog.resolve({ ...reference(), configuration: {}, contributions: [{ use: '@example/native/terminal-ui', options: {} }] }), { code: 'invalid_extension_contribution' });
  assert.throws(() => catalog.resolve({ ...reference(), configuration: {}, contributions: [{ use: '@other/native/identity', options: { prefix: 'valid' } }] }), { code: 'invalid_extension_contribution' });
  const secret = new ExtensionCatalog([{ ...plugin, manifest: { ...plugin.manifest,
    config: { fields: [{ name: 'apiKey', type: 'string', secret: true }] } } }]);
  assert.throws(() => secret.resolve({ ...reference(), configuration: { apiKey: 'synthetic-secret' } }), { code: 'invalid_extension_configuration' });
  const publicCatalog = catalog.list();
  publicCatalog[0]!.contributions.splice(0);
  assert.ok(catalog.list()[0]!.contributions.length > 0, 'a caller cannot mutate the deployed catalog');
  assert.equal(observed.starts, 0);
});

test('operator installation is atomic, version-immutable and does not activate plugin code', () => {
  const observed = state(), first = extension(observed), catalog = new ExtensionCatalog([first]);
  assert.deepEqual(catalog.install([first]), { added: 0, retained: 1 });
  const next = extension(observed, '2.0.0');
  assert.throws(() => catalog.install([next, extension(observed)]), /immutable_native_extension/);
  assert.deepEqual(catalog.list().map(item => item.version), ['1.0.0'], 'a rejected batch must not install its valid prefix');
  assert.deepEqual(catalog.install([first, next]), { added: 1, retained: 1 });
  assert.deepEqual(catalog.list().map(item => item.version), ['1.0.0', '2.0.0']);
  assert.equal(catalog.resolve({ ...reference(), configuration: {} }).plugin.setup, first.setup);
  const copy = catalog.resolve({ ...reference(), configuration: {} });
  copy.plugin.manifest.version = 'mutated';
  assert.equal(catalog.resolve({ ...reference(), configuration: {} }).plugin.manifest.version, '1.0.0');
  catalog.install(Array.from({ length: 126 }, (_, index) => extension(observed, `1.0.${index + 1}`)));
  assert.throws(() => catalog.install([extension(observed, '3.0.0')]), /too_many_native_extensions/);
  assert.equal(catalog.list().length, 128, 'the total installed catalog, not just one batch, is bounded');
  assert.equal(observed.starts, 0);
});

test('Extension resource admission is operator-owned, version-pinned and validates native contribution options without running setup', async () => {
  const observed = state(), source = extension(observed), supplied = [source];
  const p = createPlatform({ ...options, extensions: supplied });
  try {
    const user = await p.identity.createUser('author', 'extension-test-password');
    const resource = await p.resources.create(user.id, { name: 'native', spec: reference() });
    await p.resources.publish(user.id, resource.id, 'public');
    assert.equal(observed.starts, 0, 'validation and publication never execute code');
    assert.equal(p.resources.resolve(user.id, [{ id: resource.id, revision: 1 }], {}).length, 1);
    await assert.rejects(p.resources.create(user.id, { name: 'missing-version', spec: reference('2.0.0') }), { code: 'extension_unavailable' });
    await assert.rejects(p.resources.create(user.id, { name: 'missing-contribution', spec: reference('1.0.0', [{ use: '@example/native/missing', options: {} }]) }), { code: 'invalid_extension_contribution' });
    await assert.rejects(p.resources.create(user.id, { name: 'wrong-options', spec: reference('1.0.0', [{ use: '@example/native/identity', options: { prefix: 42 } }]) }), { code: 'invalid_extension_options' });
    await assert.rejects(p.resources.create(user.id, { name: 'self-approved', spec: { ...reference(), trusted: true } }));
    assert.throws(() => p.resources.resolve(user.id, [{ id: resource.id, revision: 1 }], { [resource.id]: 'foreign-tool-key' }), { code: 'invalid_resource_binding' });
    supplied.push(extension(observed, '2.0.0'));
    source.manifest.version = '3.0.0';
    await assert.rejects(p.resources.create(user.id, { name: 'mutated-policy', spec: reference('2.0.0') }), { code: 'extension_unavailable' });
    assert.equal(p.resources.resolve(user.id, [{ id: resource.id, revision: 1 }], {})[0]!.spec.kind, 'extension');
  } finally { await p.close(); }
});

test('native Extensions compose all five Agent contribution kinds in isolated real Cortx Runs and clean host effects', async () => {
  const observed = state(), requests: unknown[] = [];
  const server = createServer((request, response) => { void (async () => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw); requests.push(body);
    const result = body.messages.find((message: { role: string }) => message.role === 'tool');
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = result ? { content: result.content } : { tool_calls: [{ index: 0, id: 'identity', type: 'function', function: { name: 'echo_identity', arguments: '{}' } }] };
    response.write(`data: ${JSON.stringify({ id: 'reply', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ id: 'reply', model: 'fixture', choices: [{ delta: {}, finish_reason: result ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`);
  })().catch(error => response.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-extension-'));
  const p = createPlatform({ ...options, workspaceRoot: root, network: { allowedPrivateOrigins: [origin] }, extensions: [extension(observed)] });
  try {
    const alice = await p.identity.createUser('alice', 'extension-test-password'), bob = await p.identity.createUser('bob', 'extension-test-password');
    const contributions = ['identity', 'system', 'messages', 'observer', 'lifecycle'].map(id => ({ use: `@example/native/${id}`, options: id === 'identity' ? { prefix: 'selected' } : {} }));
    const resource = await p.resources.create(alice.id, { name: 'native', spec: reference('1.0.0', contributions) });
    await p.resources.publish(alice.id, resource.id, 'public');
    const agent = p.agents.create(alice.id, { name: 'native', description: '', definition: { instructions: 'HOST_POLICY', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(alice.id, agent.id, 'public');
    const work = [alice, bob].map(user => {
      const connection = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', model: 'fixture', baseURL: origin + '/v1', apiKey: `synthetic-${user.username}-secret`, capabilities: ['tools'] });
      const instance = p.instances.create(user.id, { name: 'default', agentId: agent.id, connectionId: connection.id });
      return { user, instance, run: p.runs.create(user.id, { instanceId: instance.id, input: 'identity' }) };
    });
    assert.deepEqual(p.extensions.install([extension(observed, '2.0.0')]), { added: 1, retained: 0 });
    await p.resources.update(alice.id, resource.id, { spec: reference('2.0.0', contributions) });
    await p.resources.publish(alice.id, resource.id, 'public');
    for (const { user, run } of work) {
      const done = await p.runs.wait(user.id, run.id, 5000);
      assert.equal(done.status, 'succeeded', JSON.stringify({ done, requests, events: p.runs.events(user.id, run.id) }));
      assert.equal(done.text, `1.0.0:selected:${run.sessionId}`);
      assert.throws(() => p.runs.get(user.id === alice.id ? bob.id : alice.id, run.id));
    }
    assert.equal(observed.starts, 2); assert.equal(observed.closes, 2);
    assert.equal(new Set(observed.scopes).size, 2); assert.ok(observed.events > 0);
    assert.ok(JSON.stringify(requests).includes('NATIVE_SYSTEM'));
    assert.ok(!JSON.stringify(requests).includes('synthetic-'));
    p.agents.update(alice.id, agent.id, { definition: { ...agent.definition, resources: [{ id: resource.id, revision: 2 }] } });
    p.agents.publish(alice.id, agent.id, 'public');
    p.instances.update(alice.id, work[0]!.instance.id, { revision: 2 });
    const upgraded = p.runs.create(alice.id, { instanceId: work[0]!.instance.id, input: 'new version' });
    const upgradedResult = await p.runs.wait(alice.id, upgraded.id, 5000);
    assert.equal(upgradedResult.status, 'succeeded', JSON.stringify(upgradedResult.error));
    assert.equal(upgradedResult.text, `2.0.0:selected:${upgraded.sessionId}`);
    assert.equal(observed.starts, 3); assert.equal(observed.closes, 3);
    p.resources.revoke(alice.id, resource.id, 1);
    assert.throws(() => p.runs.create(bob.id, { instanceId: work[1]!.instance.id, input: 'revoked' }), { code: 'resource_revoked' });
    assert.equal(observed.starts, 3);
  } finally {
    await p.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('simple code tools produce native plugins and the TypeScript resource helper produces exactly the HTTP configuration', async () => {
  let calls = 0;
  const plugin = defineCodeTool({ pluginId: '@example/status', version: '1.0.0', name: 'status', description: 'Read status', sideEffects: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, async execute() { calls++; return { success: true, output: 'healthy' }; } });
  const p = createPlatform({ ...options, extensions: [plugin] });
  try {
    const user = await p.identity.createUser('author', 'extension-test-password');
    const spec = defineExtensionResource({ pluginId: plugin.manifest.id, version: plugin.manifest.version, contributions: [{ use: '@example/status/status' }] });
    const resource = await p.resources.create(user.id, { name: 'status', spec });
    assert.deepEqual(resource.spec, spec);
    assert.equal(calls, 0);
    await p.resources.publish(user.id, resource.id, 'public');
    assert.equal(p.resources.needsTools(p.resources.resolve(user.id, [{ id: resource.id, revision: 1 }], {})), true);
  } finally { await p.close(); }
});

test('native service dependencies and events compose independently of resource order, with owned shutdown', async () => {
  const service = createServiceToken<{ value: string }>('example.value'), cleaned: string[] = [];
  const lookup = defineEvent<string, string>({ id: 'example.lookup', mode: 'first' });
  const provider = defineCortxPlugin({ manifest: { manifestVersion: 1, id: '@example/provider', name: 'Provider', version: '1.0.0', runtime: { main: 'inline' }, services: { provided: [service.id] } },
    setup(ctx) { ctx.provide(service, { value: 'native-service' }); ctx.on(lookup, value => `${value}-event`, { id: 'lookup' }); ctx.defer(() => { cleaned.push('provider'); }); } });
  const consumer = defineCortxPlugin({ manifest: { manifestVersion: 1, id: '@example/consumer', name: 'Consumer', version: '1.0.0', runtime: { main: 'inline' },
    dependencies: { '@example/provider': '^1.0.0' }, services: { required: [service.id] }, contributes: { [AGENT_TOOL]: [{ id: 'read', executable: true }] } },
    setup(ctx) {
      const value = ctx.resolve(service);
      ctx.defer(() => { cleaned.push('consumer'); });
      ctx.bind(defineContributionBinding(AGENT_TOOL, 'read', () => ({ name: 'read_service', inputSchema: { type: 'object' }, sideEffects: 'read',
        async execute() { return { success: true, output: `${value.value}:${await ctx.dispatch(lookup, 'native')}` }; } })));
    } });
  const p = createPlatform({ ...options, extensions: [consumer, provider] }), root = await mkdtemp(join(tmpdir(), 'ganyx-extension-composition-'));
  const scope = new CortxHostScope('extension-test', 'run');
  let runtime: Awaited<ReturnType<typeof createResourceRuntime>>;
  try {
    const user = await p.identity.createUser('author', 'extension-test-password');
    const references = [];
    for (const plugin of [consumer, provider]) {
      const resource = await p.resources.create(user.id, { name: plugin.manifest.name.toLowerCase(), spec: defineExtensionResource({ pluginId: plugin.manifest.id, version: '1.0.0',
        contributions: plugin === consumer ? [{ use: '@example/consumer/read' }] : [] }) });
      await p.resources.publish(user.id, resource.id, 'private');
      references.push({ id: resource.id, revision: 1 });
    }
    const connection = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', model: 'fixture', baseURL: 'https://model.example/v1', apiKey: 'synthetic-model-key', capabilities: ['tools'] });
    runtime = await createResourceRuntime({ ownerId: user.id, runId: 'native-composition', sessionId: 'native-session', input: '', history: [], signal: scope.signal,
      timeoutMs: 5000, maxTotalTokens: 1000, definition: { instructions: 'test', inputSchema: { type: 'string' }, resources: references, capabilities: ['tools'] },
      connection: { ...connection, apiKey: 'synthetic-model-key' }, resources: p.resources.resolve(user.id, references, {}) }, root, {}, {}, [], p.extensions);
    assert.ok(runtime);
    const values = await runtime.projectDomain.createAgentExtensions(runtime.contributions, scope, { instanceId: 'native-instance', sessionId: 'native-session' });
    assert.equal(values.tools.length, 1);
    const result = await values.tools[0]!.execute({}, { sessionId: 'native-session', toolCallId: 'test', workingDirectory: root, logger: noopLogger });
    assert.deepEqual(result, { success: true, output: 'native-service:native-event' });
  } finally {
    await scope.close(); await runtime?.close(); await p.close(); await rm(root, { recursive: true, force: true });
  }
  assert.deepEqual(cleaned, ['consumer', 'provider']);
});
