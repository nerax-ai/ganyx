import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { IdentityStore } from '../dist/apps/server/src/identity.js';
import { runWorker } from '../dist/apps/server/src/worker-client.js';
import { createProcessHandler } from '../dist/apps/server/src/worker-process.js';
import { createActionsHandler } from '../dist/apps/server/src/worker-actions.js';
import { defineGiteaTools, defineWebhookNotification } from '../dist/apps/server/src/connectors.js';
import { defineCodeAgents, codeWorkspaceActions } from '../dist/apps/server/src/code-agent-examples.js';
import { createKubernetesExtensions } from '../dist/apps/server/src/extensions/kubernetes.js';

test('the core build ships only the reviewed built-in extension entries', async () => {
  const directory = new URL('../dist/apps/server/src/extensions/', import.meta.url);
  assert.deepEqual(await readdir(directory), ['kubernetes.js']);
});

test('built optional Kubernetes module exposes fourteen ordinary native tools without a TypeScript loader', () => {
  assert.deepEqual(createKubernetesExtensions().map(plugin => plugin.manifest.name), ['k8s_resources', 'k8s_logs', 'k8s_metrics', 'k8s_version', 'k8s_events', 'k8s_rollout_status', 'k8s_pod_health', 'k8s_scale', 'k8s_restart', 'k8s_set_image', 'k8s_pause', 'k8s_suspend_cronjob', 'k8s_delete_pod', 'k8s_cordon']);
});

test('built optional code application imports on plain Node without a second runtime or installer', () => {
  const agents = defineCodeAgents({ repository: { id: 'repo', revision: 1 }, workspace: { id: 'workspace', revision: 1 }, artifacts: { id: 'artifacts', revision: 1 } });
  assert.equal(agents.review.subAgents.maxConcurrent, 2);
  assert.deepEqual(agents.fixbug.resources.map(ref => ref.id), ['repo', 'workspace', 'artifacts']);
  assert.deepEqual(codeWorkspaceActions.map(action => action.id), ['inspect_code', 'test_and_push_patch']);
});

test('built business authoring imports on plain Node and returns the existing portable OpenAPI resource format', () => {
  const repo = defineGiteaTools({ name: 'repo', baseURL: 'https://git.example.com', owner: 'team', repo: 'service', operations: ['getPullRequest', 'createPullRequest'] });
  assert.equal(repo.kind, 'openapi');
  assert.equal(repo.baseURL, 'https://git.example.com/api/v1/repos/team/service');
  assert.deepEqual(repo.operations, [{ operationId: 'getPullRequest' }, { operationId: 'createPullRequest' }]);
  const notify = defineWebhookNotification({ name: 'notify', baseURL: 'https://notify.example.com', path: 'events' });
  assert.equal(notify.kind, 'openapi');
  assert.deepEqual(notify.operations, [{ operationId: 'notify', name: 'notify' }]);
});

test('built identity code locates SQL assets and runs using Node', async () => {
  const store = new IdentityStore();
  try {
    const alice = await store.createUser('alice', 'built-test-password-123');
    assert.deepEqual(await store.authenticate('alice', 'built-test-password-123'), alice);
    assert.deepEqual(store.resolveSession(store.createSession(alice.id).token), alice);
  } finally {
    store.close();
  }
});

test('built Actions handler locates its deployed runner and separate cache SQL on plain Node',
  { skip: !process.env.GANYX_LEGACY_ACTIONS_MODULE, timeout: 15_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'ganyx-built-actions-')), bundle = join(root, 'bundle'), cache = join(root, 'cache');
    try {
      await mkdir(bundle); await mkdir(cache, { mode: 0o700 });
      await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ steps: [{ id: 'proof', run: "printf 'result=healthy\\n' >> \"$GITHUB_OUTPUT\"" }] }));
      const handler = createActionsHandler({ runtimeFile: process.env.GANYX_ACTIONS_RUNTIME, engineFile: process.env.GANYX_LEGACY_ACTIONS_MODULE,
        bundleRoot: bundle, workflowFile: 'workflow.json', cacheDirectory: cache, namespace: 'built-actions', env: { PATH: process.env.PATH } });
      const result = await handler({}, { scope: { ownerId: 'owner', sessionId: 'session', runId: 'run' }, signal: new AbortController().signal,
        async saveArtifact() { throw new Error('no artifact expected'); } });
      assert.equal(result.steps[0].outputs.result, 'healthy');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

for (const kind of ['openapi', 'extension', 'worker', 'connected']) test(`built server runs an authenticated ${kind} tool through real Cortx without a TypeScript loader`, { timeout: 15_000 }, async (t) => {
  const toolKeys = [];
  const toolName = kind === 'openapi' ? 'built_status' : 'native_status';
  let modelCalls = 0;
  const upstream = createHttpServer((req, res) => { void (async () => {
    if (req.url?.startsWith('/api/status')) {
      toolKeys.push(req.headers.authorization);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'healthy', echo: 'synthetic-built-tool-key' }));
      return;
    }
    assert.equal(req.url, '/v1/chat/completions');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); modelCalls++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
    if (body.messages.some(message => message.role === 'tool')) {
      assert.ok(!raw.includes('synthetic-built-tool-key'));
      const content = body.messages.find(message => message.role === 'tool').content;
      assert.ok(content.includes('healthy'), content);
      frame({ id: 'built', model: 'fixture', choices: [{ delta: { content: content.includes('healthy-v2') ? 'healthy-v2' : 'healthy' }, finish_reason: null }] });
      frame({ id: 'built', model: 'fixture', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } });
    } else {
      assert.deepEqual(body.tools.map(tool => tool.function.name), [toolName]);
      frame({ id: 'built', model: 'fixture', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_status', type: 'function', function: { name: toolName, arguments: '{"query":{"namespace":"dev"}}' } }] }, finish_reason: null }] });
      frame({ id: 'built', model: 'fixture', choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    }
    res.end('data: [DONE]\n\n');
  })().catch(error => res.destroy(error)); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(async () => { upstream.closeAllConnections(); await new Promise((resolve, reject) => upstream.close(error => error ? reject(error) : resolve())); });
  const modelOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const root = await mkdtemp(join(tmpdir(), 'ganyx-built-'));
  const keyFile = join(root, 'master.key');
  await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
  const workerConfig = join(root, 'workers.json'), workerToken = 'synthetic-built-worker-token-at-least-32-characters', workerStop = new AbortController();
  let worker, entered, cleaned = false, workerCalls = 0;
  const workerEntered = new Promise(resolve => { entered = resolve; });
  if (kind === 'worker') await writeFile(workerConfig, JSON.stringify({ actions: [{ id: 'native_status', description: 'Inspect external state', sideEffects: 'read', inputSchema: { type: 'object' }, outputSchema: { type: 'string' } }],
    workers: [{ id: 'trusted', token: workerToken, actions: ['native_status'], capacity: 1 }], leaseTtlMs: 1000 }), { mode: 0o600 });
  const extensionModule = join(root, 'native.mjs');
  const webSource = 'export function activate(host) { host.register("status", ({element}) => { element.textContent = "Built status"; return {dispose() {}}; }); }';
  const webDigest = createHash('sha256').update(webSource).digest('hex');
  const reviews = version => ({ pluginId: '@example/built', version, reference: '@example/built/web', root: '.',
    files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript', sha256: webDigest }] });
  const nativeSource = `export default [{
    manifest: { manifestVersion: 1, id: '@example/built', name: 'Built native tool', version: '1.0.0', runtime: { main: 'inline' }, config: {fields: [{name:'suffix',type:'string',default:''}]},
      contributes: { 'agent.tool': [{ id: 'status', executable: true }],
        'web.extension': [{id: 'web', executable: true, schema: {fields: [{name: 'title', type: 'string', required: true}]}}],
        'runtime.command': [{id: 'command', executable: true, schema: {fields: [{name: 'prefix', type: 'string', required: true}]}}] } },
    setup(context) { context.bind({type: 'web.extension', id: 'web', factory: settings => ({entry: 'main', items: [{id:'status',title:settings.title + context.configuration.suffix,kind:'panel',scope:'application'}]})});
      context.bind({type: 'runtime.command', id: 'command', factory: settings => ({name:settings.prefix,description:'Configured native command',async handler() {}})});
      context.bind({ type: 'agent.tool', id: 'status', factory: () => ({ name: 'native_status',
      inputSchema: { type: 'object' }, sideEffects: 'read', async execute() { return { success: true, output: 'healthy' }; }
    }) }); }
  }];`;
  if (kind === 'extension') {
    await writeFile(join(root, 'entry.js'), webSource);
    await writeFile(join(root, 'native-v1.mjs'), nativeSource);
    await writeFile(extensionModule, `export { default } from './native-v1.mjs'; export const webAssets = ${JSON.stringify([reviews('1.0.0')])};`);
  }
  if (kind === 'connected') await writeFile(extensionModule, `
    import { defineConnectedTool } from ${JSON.stringify(new URL('../dist/apps/server/src/resource-authoring.js', import.meta.url).href)};
    export default [defineConnectedTool({ pluginId: '@example/built', version: '1.0.0', name: 'native_status',
      sideEffects: 'read', inputSchema: { type: 'object' },
      connection: { kind: 'built-service', configurationSchema: { type: 'object', additionalProperties: false },
        secretSchema: { type: 'object', properties: {token: {type:'string'}}, required: ['token'], additionalProperties:false } },
      async execute(input, tool, connection) { return {success:true, output:{status:'healthy', token:connection.secrets.token}}; }
    })];`);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/apps/server/src/server.js', import.meta.url))], {
    env: { ...process.env, GANYX_HOST: '127.0.0.1', GANYX_PORT: String(port), GANYX_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`, GANYX_MASTER_KEY_FILE: keyFile, GANYX_DATA_DIR: root, GANYX_REGISTRATION_ENABLED: 'true', GANYX_ALLOWED_PRIVATE_ORIGINS: modelOrigin, GANYX_DECISION_ENABLED: 'false', GANYX_EXTENSION_MODULE: ['extension', 'connected'].includes(kind) ? extensionModule : '', GANYX_WORKER_CONFIG_FILE: kind === 'worker' ? workerConfig : '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  t.after(async () => {
    workerStop.abort(); await worker;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const fallback = setTimeout(() => child.kill('SIGKILL'), 6_000);
      try { await exit; } finally { clearTimeout(fallback); }
    }
    await rm(root, { recursive: true, force: true });
  });
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(5_000) });
  const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3_000) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { service: 'ganyx', status: 'ok', stage: 'platform' });
  const processHandler = createProcessHandler({ file: process.execPath, args: ['--input-type=module', '-e', `let raw='';for await(const chunk of process.stdin)raw+=chunk;JSON.parse(raw);console.log(JSON.stringify('healthy'));`] });
  if (kind === 'worker') worker = runWorker({ url: `http://127.0.0.1:${port}`, token: workerToken, signal: workerStop.signal,
    handlers: { async native_status(_input, context) {
      if (++workerCalls > 1) {
        entered(); await new Promise(resolve => context.signal.addEventListener('abort', resolve, { once: true }));
        cleaned = true; workerStop.abort(); context.signal.throwIfAborted();
      }
      return await processHandler(_input, context);
    } } });
  const register = await fetch(`http://127.0.0.1:${port}/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'built-user', password: 'built-test-password-123' }) });
  assert.equal(register.status, 201);
  let token;
  const call = async (path, method, body, status = 201) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(7_000) });
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };
  token = (await call('/v1/auth/login', 'POST', { username: 'built-user', password: 'built-test-password-123', mode: 'token' }, 200)).token;
  if (['extension', 'connected'].includes(kind)) {
    const catalog = await call('/v1/extensions', 'GET', undefined, 200);
    assert.equal(catalog.items[0].pluginId, '@example/built');
    if (kind === 'connected') assert.equal(catalog.items[0].connectionRequirement?.kind, 'built-service');
  }
  const workerExtension = kind === 'worker' ? (await call('/v1/extensions', 'GET', undefined, 200)).items.find(item => item.pluginId === '@ganyx-worker/actions') : undefined;
  const spec = kind === 'worker' ? { kind: 'extension', pluginId: workerExtension.pluginId, version: workerExtension.version, contributions: [{ use: `${workerExtension.pluginId}/native_status` }] }
    : kind === 'connected' ? {kind: 'extension', pluginId:'@example/built', version:'1.0.0', contributions:[{use:'@example/built/native_status'}]}
    : kind === 'extension' ? { kind: 'extension', pluginId: '@example/built', version: '1.0.0', contributions: [
    { use: '@example/built/status' }, { use: '@example/built/web', options: {title: 'Configured built Web'} },
    { use: '@example/built/command', options: {prefix: 'configured_command'} }] }
    : { kind: 'openapi', name: 'built', baseURL: modelOrigin + '/api', credentialRequired: true,
    operations: [{ operationId: 'status' }], document: { openapi: '3.1.0', paths: { '/status': { get: { operationId: 'status', parameters: [{ in: 'query', name: 'namespace', required: true, schema: { type: 'string' } }],
      responses: { '200': { description: 'Status', content: { 'application/json': { schema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] } } } } } } } } } };
  const resource = await call('/v1/resources', 'POST', { name: 'built', spec });
  await call(`/v1/resources/${resource.id}/publish`, 'POST', { visibility: 'private' });
  const tool = kind === 'openapi' ? await call('/v1/tool-connections', 'POST', { name: 'tool', origin: modelOrigin, headers: { authorization: 'Bearer synthetic-built-tool-key' } })
    : kind === 'connected' ? await call('/v1/tool-connections', 'POST', {name:'tool', origin:modelOrigin, kind:'built-service', configuration:{}, secrets:{token:'synthetic-built-tool-key'}}) : undefined;
  const model = await call('/v1/connections', 'POST', { name: 'model', protocol: 'openai-chat', model: 'fixture', apiKey: 'synthetic-built-model-key', baseURL: modelOrigin + '/v1', capabilities: ['tools'] });
  const agent = await call('/v1/agents', 'POST', { name: 'built', definition: { instructions: 'Call built_status and answer.', inputSchema: { type: 'string' }, resources: [{ id: resource.id, revision: 1 }] } });
  await call(`/v1/agents/${agent.id}/publish`, 'POST', { visibility: 'private' });
  const instance = await call('/v1/instances', 'POST', { name: 'default', agentId: agent.id, connectionId: model.id, resourceBindings: tool ? { [resource.id]: tool.id } : {} });
  const checkHost = async (title = 'Configured built Web') => {
    const host = await call(`/v1/instances/${instance.id}/ui`, 'GET', undefined, 200);
    assert.equal(host.directory.extensions.length, 1);
    assert.equal(host.directory.extensions[0].items[0].title, title);
    const asset = host.directory.extensions[0].assets[0];
    const response = await fetch(`http://127.0.0.1:${port}${asset.path}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200); assert.equal(await response.text(), webSource);
    assert.equal((await fetch(`http://127.0.0.1:${port}${asset.path}`)).status, 401);
    const command = host.directory.commands[0];
    assert.equal(command.name, 'configured_command');
    const executed = await fetch(`http://127.0.0.1:${port}${host.basePath}/commands`, { method: 'POST',
      headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
      body: JSON.stringify({reference: `${command.owner}/${command.contributionId}`, generation: command.generation, args: ''}) });
    assert.equal(executed.status, 204, await executed.text());
    return host;
  };
  const firstHost = kind === 'extension' ? await checkHost() : undefined;
  const run = await call('/v1/runs', 'POST', { instanceId: instance.id, input: 'Check status', waitMs: 5000 }, 200);
  assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
  assert.equal(run.text, 'healthy');
  assert.equal(modelCalls, 2);
  assert.deepEqual(toolKeys, kind === 'openapi' ? ['Bearer synthetic-built-tool-key'] : []);
  const events = await fetch(`http://127.0.0.1:${port}/v1/runs/${run.id}/events`, { headers: { authorization: `Bearer ${token}` } });
  const eventText = await events.text();
  assert.ok(eventText.includes('event: tool_use\n'));
  assert.ok(!eventText.includes('synthetic-built-tool-key'));
  if (kind === 'extension' && process.platform !== 'win32') {
    await writeFile(join(root, 'native-v2.mjs'), nativeSource.replace("version: '1.0.0'", "version: '2.0.0'").replace("output: 'healthy'", "output: 'healthy-v2'"));
    const entry = `import first from './native-v1.mjs'; import second from './native-v2.mjs'; export default [...first, ...second]; export const webAssets = ${JSON.stringify([reviews('1.0.0'), reviews('2.0.0')])};`;
    await writeFile(extensionModule, entry);
    const reloaded = once(child.stdout, 'data', { signal: AbortSignal.timeout(5_000) });
    child.kill('SIGHUP');
    assert.match(String((await reloaded)[0]), /1 added, 1 retained/);
    const installed = (await call('/v1/extensions', 'GET', undefined, 200)).items;
    assert.deepEqual(installed.filter(item => item.pluginId === '@example/built').map(item => item.version), ['1.0.0', '2.0.0']);
    assert.deepEqual(installed.filter(item => item.pluginId === '@ganyx-artifacts/storage').map(item => item.version), ['0.1.0']);
    assert.equal((await checkHost()).id, firstHost.id, 'adding another version cannot replace a pinned host');
    await call('/v1/extensions/reload', 'POST', {}, 404);
    await call(`/v1/resources/${resource.id}`, 'PATCH', { spec: { ...spec, version: '2.0.0' } }, 200);
    await call(`/v1/resources/${resource.id}/publish`, 'POST', { visibility: 'private' });
    await call(`/v1/agents/${agent.id}`, 'PATCH', { definition: { ...agent.definition, resources: [{ id: resource.id, revision: 2 }] } }, 200);
    await call(`/v1/agents/${agent.id}/publish`, 'POST', { visibility: 'private' });
    await call(`/v1/instances/${instance.id}`, 'PATCH', { revision: 2 }, 200);
    assert.notEqual((await checkHost()).id, firstHost.id);
    await call(firstHost.basePath, 'GET', undefined, 409);
    const updated = await call('/v1/runs', 'POST', { instanceId: instance.id, input: 'Check upgraded status', waitMs: 5000 }, 200);
    assert.equal(updated.status, 'succeeded', JSON.stringify(updated.error));
    assert.equal(updated.text, 'healthy-v2');
    assert.equal((await call(`/v1/runs/${run.id}`, 'GET', undefined, 200)).text, 'healthy');
    await writeFile(extensionModule, `throw Error('synthetic-reload-secret');`);
    const rejected = once(child.stderr, 'data', { signal: AbortSignal.timeout(5_000) });
    child.kill('SIGHUP');
    const failure = String((await rejected)[0]);
    assert.match(failure, /reload failed; previous versions retained/);
    assert.ok(!failure.includes('synthetic-reload-secret'));
    assert.deepEqual((await call('/v1/extensions', 'GET', undefined, 200)).items, installed);
    await writeFile(extensionModule, entry);
    const unchanged = once(child.stdout, 'data', { signal: AbortSignal.timeout(5_000) });
    child.kill('SIGHUP');
    assert.match(String((await unchanged)[0]), /0 added, 2 retained/);
    const afterFailure = await call('/v1/runs', 'POST', { instanceId: instance.id, input: 'Still available', waitMs: 5000 }, 200);
    assert.equal(afterFailure.status, 'succeeded', JSON.stringify(afterFailure.error));
    assert.equal(afterFailure.text, 'healthy-v2');
  }
  if (kind === 'extension') {
    const host = await checkHost(), descriptor = host.directory.extensions[0];
    const configured = await fetch(`http://127.0.0.1:${port}${host.basePath}/configure`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
        'X-Cortx-UI-Contribution': `${descriptor.owner}/${descriptor.contributionId}`, 'X-Cortx-UI-Generation': String(descriptor.generation) },
      body: JSON.stringify({ type: 'plugin.configure', pluginId: descriptor.owner, configuration: { suffix: ' personal' } }) });
    assert.equal(configured.status, 200, await configured.clone().text());
    assert.deepEqual(await configured.json(), { ok: true });
    assert.notEqual((await checkHost('Configured built Web personal')).id, host.id);
    await call(host.basePath, 'GET', undefined, 409);
    const saved = await call(`/v1/instances/${instance.id}`, 'GET', undefined, 200);
    assert.deepEqual(saved.extensionConfigurations[resource.id].configuration, { suffix: ' personal' });
    const personal = await call('/v1/runs', 'POST', { instanceId: instance.id, input: 'Personal config', waitMs: 5000 }, 200);
    assert.equal(personal.status, 'succeeded', JSON.stringify(personal.error));
    assert.deepEqual(personal.resources[0].configuration, { suffix: ' personal' });
    assert.deepEqual((await call(`/v1/runs/${run.id}`, 'GET', undefined, 200)).resources[0].configuration, {});
  }
  if (kind === 'worker') {
    await call('/v1/runs', 'POST', { instanceId: instance.id, input: 'Wait for shutdown' }, 202);
    await workerEntered;
  }
  child.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null]);
  if (kind === 'worker') { await worker; assert.equal(cleaned, true, 'SIGTERM keeps the cleanup HTTP endpoint available until the Worker acknowledges'); }
});
