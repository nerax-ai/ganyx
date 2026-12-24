import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import Database from 'better-sqlite3';
import { defineCortxPlugin, defineContributionBinding, RUNTIME_COMMAND, WEB_EXTENSION, WORKSPACE_PROVIDER_CONTRIBUTION } from '@cortx/sdk';
import { createPlatform } from './platform';
import { createApp } from './app';

const pluginId = '@example/host';
const commandRef = `${pluginId}/command`, webRef = `${pluginId}/web`, workspaceRef = `${pluginId}/workspace`;
const source = 'export function activate(host) { host.register("status", ({element}) => { element.textContent = "ready"; }); }';
const sha256 = createHash('sha256').update(source).digest('hex');
const options = { databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(4) };

function extension(events: string[], broken = false) {
  return defineCortxPlugin({
    manifest: { manifestVersion: 1, id: pluginId, name: 'Host example', version: '1.0.0', runtime: { main: 'inline' }, contributes: {
      [RUNTIME_COMMAND]: [{ id: 'command', executable: true, schema: { fields: [{ name: 'prefix', type: 'string', required: true }] } }],
      [WEB_EXTENSION]: [{ id: 'web', executable: true, schema: { fields: [{ name: 'title', type: 'string', required: true }] } }],
      [WORKSPACE_PROVIDER_CONTRIBUTION]: [{ id: 'workspace', executable: true, schema: { fields: [{ name: 'prefix', type: 'string', required: true }] } }],
    }, config: { fields: [{ name: 'label', type: 'string', default: 'Shared' }] } },
    setup(ctx) {
      ctx.bind(defineContributionBinding(RUNTIME_COMMAND, 'command', (settings, host) => {
        events.push(`command-created:${host.instanceId}`);
        host.defer(() => { events.push(`close:${host.instanceId}`); });
        if (broken) {
          host.defer(() => { throw new Error('synthetic-cleanup-failure'); });
          return { name: 'invalid-command' } as never;
        }
        return { name: 'status', description: 'Read status', async handler(args, call) {
          events.push(`${settings.prefix}:${host.instanceId}:${args}`);
          if (args === 'wait') await new Promise<void>((resolve, reject) => {
            const abort = () => reject(call.signal?.reason ?? new Error('cancelled'));
            if (call.signal?.aborted) abort();
            else call.signal?.addEventListener('abort', abort, { once: true });
          });
        } };
      }));
      ctx.bind(defineContributionBinding(WEB_EXTENSION, 'web', settings => ({
        entry: 'main', items: [{ id: 'status', kind: 'panel', title: `${settings.title}:${ctx.configuration.label}`, scope: 'application' }],
      })));
      ctx.bind(defineContributionBinding(WORKSPACE_PROVIDER_CONTRIBUTION, 'workspace', (settings, host) => {
        events.push(`workspace:${host.workspace?.root}`);
        host.defer(() => { events.push('workspace-close'); });
        return { async readText() { return { content: `${settings.prefix}:${host.workspace!.root}`, provenance: { source: 'workspace-file', trust: 'untrusted' } }; } } as never;
      }));
    },
  });
}

async function fixture(select: string[] = [commandRef, webRef, workspaceRef], reviewed = true, broken = false, persistent = false) {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-extension-host-')), events: string[] = [];
  await writeFile(join(root, 'entry.js'), source);
  const p = createPlatform({ ...options, databasePath: persistent ? join(root, 'db.sqlite') : ':memory:', workspaceRoot: join(root, 'workspaces'), extensions: [extension(events, broken)],
    extensionAssets: reviewed ? [{ pluginId, version: '1.0.0', reference: webRef, root,
      files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript', sha256 }] }] : [] });
  const alice = await p.identity.createUser('alice', 'host-example-password'), bob = await p.identity.createUser('bob', 'host-example-password');
  const resource = await p.resources.create(alice.id, { name: 'native', spec: { kind: 'extension', pluginId, version: '1.0.0',
    contributions: select.map(use => ({ use, options: use === webRef ? { title: 'Configured status' } : { prefix: 'configured' } })) } });
  await p.resources.publish(alice.id, resource.id, 'public');
  const agent = p.agents.create(alice.id, { name: 'host', description: '', definition: { instructions: 'test', inputSchema: { type: 'string' }, capabilities: [], resources: [{ id: resource.id, revision: 1 }] } });
  p.agents.publish(alice.id, agent.id, 'public');
  const instances = [alice, bob].map(user => {
    const connection = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', model: 'fixture', baseURL: 'https://model.example/v1', apiKey: 'synthetic-key', capabilities: [] });
    return p.instances.create(user.id, { name: 'default', agentId: agent.id, connectionId: connection.id });
  });
  return { p, root, events, alice, bob, resource, agent, instances,
    async close() { await p.close(); await rm(root, { recursive: true, force: true }); } };
}

test('selected native Web/command/workspace hosts isolate instances and retain command options without a model call', async () => {
  const f = await fixture();
  try {
    const [a, b] = await Promise.all([f.p.extensionHosts.ui(f.alice.id, f.instances[0]!.id), f.p.extensionHosts.ui(f.bob.id, f.instances[1]!.id)]);
    assert.notEqual(a.id, b.id);
    assert.equal(a.directory.extensions.length, 1);
    assert.equal(a.directory.extensions[0]!.items[0]!.title, 'Configured status:Shared');
    assert.equal(a.directory.commands.length, 1, 'required native command options are used');
    const command = a.directory.commands[0]!;
    await f.p.extensionHosts.execute(f.alice.id, f.instances[0]!.id, a.id, commandRef, command.generation, 'read', new AbortController().signal);
    assert.ok(f.events.some(event => event.startsWith('configured:') && event.endsWith(':read')));
    assert.ok(!f.events.some(event => event.startsWith('undefined:')));
    await assert.rejects(f.p.extensionHosts.ui(f.bob.id, f.instances[0]!.id));
    const content = await f.p.extensionHosts.withWorkspace(f.alice.id, f.instances[0]!.id, a.id, workspaceRef,
      (provider, boundary) => provider.readText({ boundary } as never));
    assert.equal(content.content, `configured:${join(f.root, 'workspaces', f.alice.id, f.instances[0]!.id)}`);
    const asset = a.directory.extensions[0]!.assets[0]!;
    assert.ok(asset.path.startsWith(a.basePath + '/assets/'));
    assert.equal(Buffer.from((await f.p.extensionHosts.asset(f.alice.id, f.instances[0]!.id, a.id, pluginId, 'web', a.directory.extensions[0]!.generation, 'main', sha256))!.data).toString(), source);
    await assert.rejects(f.p.extensionHosts.execute(f.alice.id, f.instances[0]!.id, b.id, commandRef, command.generation, 'forged', new AbortController().signal));
  } finally { await f.close(); }
  assert.ok(f.events.includes('workspace-close'));
});

test('native UI configuration is instance-owned, version-bound and fenced by the selected contribution generation', async () => {
  const f = await fixture([webRef]);
  try {
    const app = createApp(f.p), instance = f.instances[0]!;
    const token = f.p.identity.createSession(f.alice.id).token;
    const other = f.p.identity.createSession(f.bob.id).token;
    const host = await f.p.extensionHosts.ui(f.alice.id, instance.id);
    const descriptor = host.directory.extensions[0]!;
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json',
      'X-Cortx-UI-Contribution': webRef, 'X-Cortx-UI-Generation': String(descriptor.generation) };
    const body = JSON.stringify({ type: 'plugin.configure', pluginId, configuration: { label: 'Personal' } });
    const path = host.basePath + '/configure';
    const post = (changes: Record<string, string> = {}, data = body) => app.request(path, { method: 'POST', headers: { ...headers, ...changes }, body: data });
    assert.equal((await post({ authorization: `Bearer ${other}` })).status, 404);
    assert.equal((await post({ 'X-Cortx-UI-Generation': '999' })).status, 409);
    assert.equal((await post({ 'X-Cortx-UI-Contribution': commandRef })).status, 409);
    assert.equal((await post({}, JSON.stringify({ type: 'plugin.configure', pluginId: '@other/plugin', configuration: {} }))).status, 403);
    assert.equal((await post({}, JSON.stringify({ type: 'plugin.configure', pluginId, configuration: { unknown: true } }))).status, 422);
    assert.equal((await post()).status, 200);
    assert.deepEqual(f.p.instances.get(f.alice.id, instance.id).extensionConfigurations, {
      [f.resource.id]: { revision: 1, configuration: { label: 'Personal' } },
    });
    assert.equal((await post()).status, 409, 'retained native UI handles cannot configure the replacement host');
    const next = await f.p.extensionHosts.ui(f.alice.id, instance.id);
    assert.notEqual(next.id, host.id);
    assert.equal(next.directory.extensions[0]!.items[0]!.title, 'Configured status:Personal');
    const bob = await f.p.extensionHosts.ui(f.bob.id, f.instances[1]!.id);
    assert.equal(bob.directory.extensions[0]!.items[0]!.title, 'Configured status:Shared');
    assert.deepEqual(f.p.resources.revision(f.alice.id, f.resource.id, 1).spec, f.resource.spec, 'shared published defaults remain immutable');
    await f.p.resources.publish(f.alice.id, f.resource.id, 'public');
    f.p.agents.update(f.alice.id, f.agent.id, { definition: { ...f.agent.definition, resources: [{ id: f.resource.id, revision: 2 }] } });
    f.p.agents.publish(f.alice.id, f.agent.id, 'public');
    assert.throws(() => f.p.instances.update(f.alice.id, instance.id, { revision: 2 }), { code: 'extension_configuration_changed' });
    f.p.instances.update(f.alice.id, instance.id, { revision: 2, extensionConfigurations: {} });
    assert.equal((await f.p.extensionHosts.ui(f.alice.id, instance.id)).directory.extensions[0]!.items[0]!.title, 'Configured status:Shared');
  } finally { await f.close(); }
});

test('personal Extension configuration survives a fresh platform and never rewrites admitted Run snapshots', async () => {
  const f = await fixture([webRef], true, false, true);
  let reopened: ReturnType<typeof createPlatform> | undefined;
  const gates: (() => void)[] = [];
  try {
    await f.p.close();
    reopened = createPlatform({ ...options, databasePath: join(f.root, 'db.sqlite'), workspaceRoot: join(f.root, 'workspaces'),
      extensions: [extension([])], executor: { async execute(request) {
        const config = request.resources![0]!.spec;
        assert.equal(config.kind, 'extension');
        if (request.input === 'hold') await new Promise<void>((resolve, reject) => {
          gates.push(resolve);
          request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
        });
        request.assertResources!();
        return { text: JSON.stringify(config.kind === 'extension' ? config.configuration : {}), messages: [], usage: { inputTokens: 1, outputTokens: 1 } };
      } } });
    const p = reopened, instance = f.instances[0]!;
    p.instances.update(f.alice.id, instance.id, { extensionConfigurations: { [f.resource.id]: { revision: 1, configuration: { label: 'Before' } } } });
    const before = p.runs.create(f.alice.id, { instanceId: instance.id, input: 'hold' });
    while (!gates.length) await new Promise(resolve => setImmediate(resolve));
    p.instances.update(f.alice.id, instance.id, { extensionConfigurations: { [f.resource.id]: { revision: 1, configuration: { label: 'After' } } } });
    const after = p.runs.create(f.alice.id, { instanceId: instance.id, input: 'now' });
    assert.equal((await p.runs.wait(f.alice.id, after.id)).text, '{"label":"After"}');
    gates[0]!();
    const old = await p.runs.wait(f.alice.id, before.id);
    assert.equal(old.status, 'succeeded');
    assert.equal(old.text, '{"label":"Before"}');
    assert.deepEqual(old.resources![0]!.configuration, { label: 'Before' });
    p.resources.revalidate(f.alice.id, old.resources!);
    await p.close();
    reopened = createPlatform({ ...options, databasePath: join(f.root, 'db.sqlite'), workspaceRoot: join(f.root, 'workspaces'), extensions: [extension([])] });
    assert.deepEqual(reopened.instances.get(f.alice.id, instance.id).extensionConfigurations, { [f.resource.id]: { revision: 1, configuration: { label: 'After' } } });
    assert.equal(reopened.runs.get(f.alice.id, before.id).text, old.text);
    const effective = reopened.resources.resolve(f.alice.id, [{ id: f.resource.id, revision: 1 }], {},
      { configurations: reopened.instances.get(f.alice.id, instance.id).extensionConfigurations });
    assert.deepEqual(effective[0]!.spec.kind === 'extension' ? effective[0]!.spec.configuration : null, { label: 'After' });
    assert.throws(() => reopened!.instances.update(f.alice.id, instance.id, { extensionConfigurations: { missing: { revision: 1, configuration: {} } } }), { code: 'invalid_extension_configuration' });
    assert.throws(() => reopened!.instances.update(f.bob.id, instance.id, { extensionConfigurations: {} }), { code: 'not_found' });
    assert.throws(() => reopened!.instances.update(f.alice.id, instance.id, { extensionConfigurations: { [f.resource.id]: { revision: 1, configuration: { label: 42 } } } }), { code: 'invalid_extension_configuration' });
    reopened.resources.revoke(f.alice.id, f.resource.id, 1);
    assert.throws(() => reopened!.resources.revalidate(f.alice.id, old.resources!), { code: 'resource_revoked' });
  } finally { gates.forEach(resolve => resolve()); await reopened?.close(); await f.close(); }
});

test('an old development database missing instance configuration is rejected without resetting user data', async () => {
  const f = await fixture([commandRef], false, false, true);
  try {
    await f.p.close();
    const db = new Database(join(f.root, 'db.sqlite'));
    try {
      db.exec('ALTER TABLE instances DROP COLUMN extension_configurations');
      assert.throws(() => createPlatform({ ...options, databasePath: join(f.root, 'db.sqlite') }), /extension_configurations/);
      assert.equal((db.prepare('SELECT username FROM users WHERE id = ?').get(f.alice.id) as { username: string }).username, 'alice');
      assert.equal((db.prepare('SELECT id FROM instances WHERE id = ?').get(f.instances[0]!.id) as { id: string }).id, f.instances[0]!.id);
    } finally { db.close(); }
  } finally { await f.close(); }
});

test('concurrent directory reads share one native host, and instance rebinding cancels an active command', { timeout: 5_000 }, async () => {
  const f = await fixture([commandRef]);
  try {
    const instance = f.instances[0]!;
    const hosts = await Promise.all(Array.from({ length: 12 }, () => f.p.extensionHosts.ui(f.alice.id, instance.id)));
    assert.equal(new Set(hosts.map(host => host.id)).size, 1);
    assert.equal(f.events.filter(event => event.startsWith('command-created:')).length, 1);
    const host = hosts[0]!, command = host.directory.commands[0]!;
    const running = assert.rejects(f.p.extensionHosts.execute(f.alice.id, instance.id, host.id, commandRef, command.generation, 'wait', new AbortController().signal));
    while (!f.events.some(value => value.endsWith(':wait'))) await new Promise(resolve => setTimeout(resolve, 1));
    f.p.agents.publish(f.alice.id, f.agent.id, 'public');
    f.p.instances.update(f.alice.id, instance.id, { revision: 2 });
    await running;
    assert.notEqual((await f.p.extensionHosts.ui(f.alice.id, instance.id)).id, host.id);
  } finally { await f.close(); }
});

test('real HTTP extension streams enforce concurrent subscription limits and close on logout/revocation', { timeout: 10_000 }, async () => {
  const f = await fixture([commandRef]);
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: createApp(f.p).fetch });
  await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const controllers: AbortController[] = [];
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  const token = f.p.identity.createSession(f.alice.id).token;
  const otherToken = f.p.identity.createSession(f.bob.id).token;
  const read = async (reader: ReadableStreamDefaultReader<Uint8Array>) => reader.read();
  try {
    const a = await f.p.extensionHosts.ui(f.alice.id, f.instances[0]!.id);
    const b = await f.p.extensionHosts.ui(f.bob.id, f.instances[1]!.id);
    const open = async (path: string, auth: string) => {
      const controller = new AbortController(); controllers.push(controller);
      const response = await fetch(origin + path + '/events', { headers: { authorization: `Bearer ${auth}` },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]) });
      if (response.ok) { const reader = response.body!.getReader(); readers.push(reader); await read(reader); }
      else await response.body?.cancel();
      return response;
    };
    assert.equal((await open(b.basePath, otherToken)).status, 200);
    const opened = await Promise.all(Array.from({ length: 10 }, () => open(a.basePath, token)));
    assert.equal(opened.filter(response => response.status === 200).length, 8);
    assert.equal(opened.filter(response => response.status === 429).length, 2);
    f.p.identity.revokeSession(token);
    for (const reader of readers.slice(1)) {
      while (!(await read(reader)).done) { /* Drain the last native invalidation before disconnect. */ }
    }
    assert.equal((await open(a.basePath, token)).status, 401);
    f.p.resources.revoke(f.alice.id, f.resource.id, 1);
    while (!(await read(readers[0]!)).done) { /* The other owner is also affected by version revocation. */ }
  } finally {
    controllers.forEach(controller => controller.abort());
    await Promise.all(readers.map(reader => reader.cancel().catch(() => {})));
    await f.p.close();
    if ('closeAllConnections' in server) server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(f.root, { recursive: true, force: true });
  }
});

test('idle host cache reclamation cannot evict an executing command or permanently exhaust the service', { timeout: 10_000 }, async () => {
  const f = await fixture([commandRef]);
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  try {
    const instance = f.instances[0]!, first = await f.p.extensionHosts.ui(f.alice.id, instance.id);
    running = assert.rejects(f.p.extensionHosts.execute(f.alice.id, instance.id, first.id, commandRef, first.directory.commands[0]!.generation, 'wait', controller.signal));
    while (!f.events.some(value => value.endsWith(':wait'))) await new Promise(resolve => setTimeout(resolve, 1));
    let latest = first;
    for (let index = 0; index < 129; index++) {
      const extra = f.p.instances.create(f.alice.id, { name: `cache-${index}`, agentId: f.agent.id, connectionId: instance.connectionId });
      latest = await f.p.extensionHosts.ui(f.alice.id, extra.id);
    }
    assert.notEqual(latest.id, first.id);
    assert.equal((await f.p.extensionHosts.ui(f.alice.id, instance.id)).id, first.id, 'active hosts are not idle eviction candidates');
    assert.ok(f.events.some(value => value.startsWith('close:')), 'idle hosts are closed rather than only forgotten');
    const extra = f.p.instances.create(f.alice.id, { name: 'concurrent-full-cache', agentId: f.agent.id, connectionId: instance.connectionId });
    const opened = await Promise.all(Array.from({ length: 12 }, () => f.p.extensionHosts.ui(f.alice.id, extra.id)));
    assert.equal(new Set(opened.map(host => host.id)).size, 1, 'reclamation must recheck the cache after asynchronous close');
  } finally { controller.abort(); await running; await f.close(); }
});

test('failed native assembly keeps cleanup failures owned and reports them at platform shutdown', async () => {
  const f = await fixture([commandRef], false, true);
  try {
    await assert.rejects(f.p.extensionHosts.ui(f.alice.id, f.instances[0]!.id));
    await assert.rejects(f.p.close(), /cleanup/i);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('subscription admission reserves capacity before asynchronous native watch setup', { timeout: 5_000 }, async () => {
  const f = await fixture([commandRef]);
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  try {
    const host = await f.p.extensionHosts.ui(f.alice.id, f.instances[0]!.id);
    const watch = f.p.extensionHosts.watch.bind(f.p.extensionHosts);
    let entered = 0;
    f.p.extensionHosts.watch = async (...args) => { if (++entered === 8) release(); await barrier; return watch(...args); };
    const app = createApp(f.p), token = f.p.identity.createSession(f.alice.id).token;
    const responses = await Promise.all(Array.from({ length: 9 }, () => app.request(`${host.basePath}/events`, { headers: { authorization: `Bearer ${token}` } })));
    for (const response of responses) {
      if (response.ok) { const reader = response.body!.getReader(); readers.push(reader); await reader.read(); }
      else await response.body?.cancel();
    }
    assert.equal(responses.filter(response => response.status === 200).length, 8);
    assert.equal(responses.filter(response => response.status === 429).length, 1);
  } finally { release(); await Promise.all(readers.map(reader => reader.cancel())); await f.close(); }
});

test('host selection cannot expose other native contributions and unreviewed assets never load', async () => {
  const selected = await fixture([commandRef]);
  try {
    const ui = await selected.p.extensionHosts.ui(selected.alice.id, selected.instances[0]!.id);
    assert.equal(ui.directory.extensions.length, 0);
    await assert.rejects(selected.p.extensionHosts.withWorkspace(selected.alice.id, selected.instances[0]!.id, ui.id, workspaceRef, async () => 'forged'));
  } finally { await selected.close(); }
  const unreviewed = await fixture([webRef], false);
  try {
    const ui = await unreviewed.p.extensionHosts.ui(unreviewed.alice.id, unreviewed.instances[0]!.id);
    assert.equal(ui.directory.extensions.length, 0);
    assert.ok(ui.directory.diagnostics.length > 0);
  } finally { await unreviewed.close(); }
});

test('operator review hot loading is atomic and refreshes only the selected version without accepting changed reviewed bytes', async () => {
  const f = await fixture([webRef], false);
  try {
    const instance = f.instances[0]!, before = await f.p.extensionHosts.ui(f.alice.id, instance.id);
    assert.equal(before.directory.extensions.length, 0);
    const review = { pluginId, version: '1.0.0', reference: webRef, root: f.root,
      files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript' as const, sha256 }] };
    f.p.extensions.install([], [review]);
    review.files[0]!.sha256 = '0'.repeat(64);
    const admitted = await f.p.extensionHosts.ui(f.alice.id, instance.id);
    assert.notEqual(admitted.id, before.id);
    assert.equal(admitted.directory.extensions.length, 1);
    assert.throws(() => f.p.extensions.install([], [review]), /immutable|review/);
    assert.equal((await f.p.extensionHosts.ui(f.alice.id, instance.id)).id, admitted.id);
    await assert.rejects(f.p.extensionHosts.ui(f.alice.id, instance.id, before.id));
    const next = extension([]); next.manifest.version = '2.0.0';
    assert.throws(() => f.p.extensions.install([next], [{ ...review, version: '2.0.0', reference: `${pluginId}/missing` }]), /review/);
    assert.ok(!f.p.extensions.list().some(item => item.version === '2.0.0'), 'invalid review cannot install even a valid code prefix');
  } finally { await f.close(); }
  const mismatch = await fixture([webRef]);
  try {
    await writeFile(join(mismatch.root, 'entry.js'), 'unreviewed modified bytes');
    const host = await mismatch.p.extensionHosts.ui(mismatch.alice.id, mismatch.instances[0]!.id);
    assert.equal(host.directory.extensions.length, 0);
    assert.ok(host.directory.diagnostics.length > 0);
  } finally { await mismatch.close(); }
});

test('malformed operator reviews fail before any host is requested', () => {
  const valid = { pluginId, version: '1.0.0', reference: webRef, root: '/tmp',
    files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript', sha256 }] };
  const files = valid.files;
  for (const review of [
    { ...valid, pluginId: '@other/plugin' }, { ...valid, reference: `${pluginId}/command` },
    { ...valid, files: [{ ...files[0], sha256: 'wrong' }] }, { ...valid, files: [files[0], files[0]] },
    { ...valid, files: [{ ...files[0], file: '../entry.js' }] },
  ]) assert.throws(() => createPlatform({ ...options, extensions: [extension([])], extensionAssets: [review] as never }), /review/);
});

test('normal publication preserves a pinned host; revocation cancels its command and rejects retained host identities', async () => {
  const f = await fixture([commandRef]);
  try {
    const instance = f.instances[0]!, first = await f.p.extensionHosts.ui(f.alice.id, instance.id), command = first.directory.commands[0]!;
    await f.p.resources.publish(f.alice.id, f.resource.id, 'public');
    assert.equal((await f.p.extensionHosts.ui(f.alice.id, instance.id)).id, first.id);
    const running = f.p.extensionHosts.execute(f.alice.id, instance.id, first.id, commandRef, command.generation, 'wait', new AbortController().signal);
    const rejected = assert.rejects(running);
    while (!f.events.some(value => value.endsWith(':wait'))) await new Promise(resolve => setTimeout(resolve, 1));
    f.p.resources.revoke(f.alice.id, f.resource.id, 1);
    await rejected;
    await assert.rejects(f.p.extensionHosts.ui(f.alice.id, instance.id));
    assert.ok(f.events.some(value => value.startsWith('close:')));
    f.p.agents.update(f.alice.id, f.agent.id, { definition: { ...f.agent.definition, resources: [{ id: f.resource.id, revision: 2 }] } });
    f.p.agents.publish(f.alice.id, f.agent.id, 'public');
    f.p.instances.update(f.alice.id, instance.id, { revision: 2 });
    const second = await f.p.extensionHosts.ui(f.alice.id, instance.id);
    assert.notEqual(second.id, first.id);
    await assert.rejects(f.p.extensionHosts.execute(f.alice.id, instance.id, first.id, commandRef, command.generation, 'stale', new AbortController().signal));
  } finally { await f.close(); }
});

test('native host HTTP routes authorize every directory, asset and command without exposing operator paths', async () => {
  const f = await fixture([commandRef, webRef]);
  try {
    const app = createApp(f.p), instance = f.instances[0]!;
    const aliceToken = f.p.identity.createSession(f.alice.id).token, bobToken = f.p.identity.createSession(f.bob.id).token;
    const headers = { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' };
    const request = (path: string, init?: RequestInit) => app.request(`https://ganyx.example${path}`, init);
    const path = `/v1/instances/${instance.id}/ui`;
    assert.equal((await request(path)).status, 401);
    assert.equal((await request(path, { headers: { authorization: `Bearer ${bobToken}` } })).status, 404);
    const opened = await request(path, { headers });
    assert.equal(opened.status, 200);
    const host = await opened.json() as { id: string; basePath: string; directory: import('@cortx/sdk').UiDirectory };
    assert.ok(!JSON.stringify(host).includes(f.root));
    assert.deepEqual(await (await request(host.basePath, { headers })).json(), host.directory);
    const asset = host.directory.extensions[0]!.assets[0]!;
    assert.equal((await request(asset.path)).status, 401);
    assert.equal(await (await request(asset.path, { headers })).text(), source);
    const command = { reference: commandRef, generation: host.directory.commands[0]!.generation, args: 'http' };
    assert.equal((await request(`${host.basePath}/commands`, { method: 'POST', headers, body: JSON.stringify(command) })).status, 204);
    assert.equal((await request(`${host.basePath}/commands`, { method: 'POST', headers, body: JSON.stringify({ ...command, generation: 999 }) })).status, 409);
    const appToken = f.p.tokens.create(f.alice.id, { name: 'restricted', agentIds: [f.agent.id], scopes: ['agents:read', 'runs:write'], expiresInDays: 1 });
    assert.equal((await request(path, { headers: { authorization: `Bearer ${appToken.token}` } })).status, 403);
    f.p.resources.revoke(f.alice.id, f.resource.id, 1);
    assert.equal((await request(asset.path, { headers })).status, 409);
    assert.equal((await request(`${host.basePath}/commands`, { method: 'POST', headers, body: JSON.stringify(command) })).status, 409);
  } finally { await f.close(); }
});
