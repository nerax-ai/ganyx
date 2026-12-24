import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPlatform, type PlatformOptions } from './platform';
import { inspectPluginFiles } from './plugin-resources';

const options = { databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(6) };
const files = (script: string, event = 'UserPromptSubmit', controls: Record<string, unknown> = {}) => ({
  '.claude-plugin/plugin.json': JSON.stringify({ name: 'hooks-demo', version: '1.0.0' }),
  'skills/info/SKILL.md': '---\nname: info\ndescription: Read info\n---\nINFO_ONLY',
  'hooks/hooks.json': JSON.stringify({ hooks: { [event]: [{ hooks: [{ type: 'command', command: process.execPath,
    args: ['${PLUGIN_ROOT}/hooks/main.cjs'], ...controls }] }] } }),
  'hooks/main.cjs': script,
});
async function spec(script: string, event = 'UserPromptSubmit', controls: Record<string, unknown> = {}) {
  const contents = files(script, event, controls), catalog = await inspectPluginFiles(contents);
  return { kind: 'plugin' as const, name: 'hooks-demo', files: contents, selection: [catalog.resources.find(item => item.kind === 'hook')!.id] };
}
const contextHook = `let raw=''; process.stdin.on('data',c=>raw+=c); process.stdin.on('end',()=>{
  const input=JSON.parse(raw);
  console.log(JSON.stringify({hookSpecificOutput:{hookEventName:input.hook_event_name,additionalContext:
    'NATIVE_CONTEXT:'+input.prompt+':'+input.session_id+':ENV='+String(process.env.GANYX_HOOK_TEST_SECRET)}}));
});`;

test('native command Hook declarations can be published, but only an operator-approved exact revision can be bound', async () => {
  const p = createPlatform(options);
  try {
    const user = await p.identity.createUser('owner', 'hooks-test-password');
    const declaration = await spec(contextHook), inspected = await inspectPluginFiles(declaration.files);
    assert.equal(inspected.resources.find(item => item.kind === 'hook')?.selectable, true);
    assert.equal(inspected.resources.find(item => item.kind === 'hook')?.requiresTrust, true);
    const resource = await p.resources.create(user.id, { name: 'native-hooks', spec: { ...declaration, selection: [...declaration.selection, 'hooks-demo:skill:info'] } });
    const revision = await p.resources.publish(user.id, resource.id, 'public');
    assert.throws(() => p.resources.resolve(user.id, [{ id: resource.id, revision: 1 }], {}), { code: 'plugin_trust_required' });
    assert.ok(p.resources.resolve(user.id, [{ id: resource.id, revision: 1, selection: ['hooks-demo:skill:info'] }], {}).length);
    assert.equal(revision.digest.length, 64);
    await assert.rejects(p.resources.create(user.id, { name: 'forged', spec: { ...declaration, trusted: true } }));
    const unsupported = await spec(contextHook, 'UserPromptSubmit', { type: 'http', url: 'https://example.com/hook' });
    await assert.rejects(p.resources.create(user.id, { name: 'unsupported', spec: unsupported }), { code: 'unsupported_plugin_resource' });
  } finally { await p.close(); }
});

async function fixture(script: string, controls: Record<string, unknown> = {}) {
  const declaration = await spec(script, 'UserPromptSubmit', controls);
  const seed = createPlatform(options);
  let digest: string;
  try {
    const user = await seed.identity.createUser('seed', 'hooks-test-password');
    const resource = await seed.resources.create(user.id, { name: 'native', spec: declaration });
    digest = (await seed.resources.publish(user.id, resource.id, 'private')).digest;
  } finally { await seed.close(); }
  const requests: unknown[] = [];
  const server = createServer((request, response) => { void (async () => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    requests.push(JSON.parse(raw));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'reply', model: 'caller-model', choices: [{ delta: { content: 'ok' }, finish_reason: null }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ id: 'reply', model: 'caller-model', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`);
  })().catch(error => response.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const root = await mkdtemp(join(tmpdir(), 'ganyx-hooks-')), origin = `http://127.0.0.1:${address.port}`;
  const trusted = [digest];
  const config: PlatformOptions = { ...options, workspaceRoot: root, network: { allowedPrivateOrigins: [origin] }, trustedPluginDigests: trusted };
  const p = createPlatform(config);
  const user = await p.identity.createUser('owner', 'hooks-test-password');
  const resource = await p.resources.create(user.id, { name: 'native', spec: declaration });
  await p.resources.publish(user.id, resource.id, 'public');
  const connection = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', model: 'caller-model', baseURL: origin + '/v1', apiKey: 'synthetic-model-key', capabilities: [] });
  function instance(owner = user.id) {
    const agent = p.agents.create(owner, { name: `agent-${p.agents.page(owner).items.length}`, description: '', definition: { instructions: 'HOST_POLICY', inputSchema: { type: 'string' }, capabilities: [], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(owner, agent.id, 'private');
    return p.instances.create(owner, { name: 'default', agentId: agent.id, connectionId: connection.id });
  }
  return { p, user, resource, declaration, digest, trusted, root, requests, instance,
    async close() { await p.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); } };
}

test('approved Hooks execute through the real Cortx lifecycle without inheriting the server environment or changing the caller model', async () => {
  const f = await fixture(contextHook);
  const previous = process.env.GANYX_HOOK_TEST_SECRET;
  process.env.GANYX_HOOK_TEST_SECRET = 'synthetic-host-secret';
  try {
    const instance = f.instance();
    const run = f.p.runs.create(f.user.id, { instanceId: instance.id, input: 'hello' });
    const done = await f.p.runs.wait(f.user.id, run.id, 5000);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
    const body = JSON.stringify(f.requests);
    assert.ok(body.includes(`NATIVE_CONTEXT:hello:${run.sessionId}:ENV=undefined`), JSON.stringify({ body, events: f.p.runs.events(f.user.id, run.id) }));
    assert.ok(body.includes('HOST_POLICY'));
    assert.ok(!body.includes('synthetic-host-secret') && !body.includes('synthetic-model-key'));
    assert.equal((f.requests[0] as { model: string }).model, 'caller-model');
    assert.ok(!(await readdir(f.root, { recursive: true })).some(path => path.includes('.ganyx-plugins-')));
  } finally {
    if (previous === undefined) delete process.env.GANYX_HOOK_TEST_SECRET; else process.env.GANYX_HOOK_TEST_SECRET = previous;
    await f.close();
  }
});

test('code approval is content-pinned, not supplied by the resource author or a mutable caller policy', async () => {
  const f = await fixture(contextHook);
  try {
    await f.p.resources.update(f.user.id, f.resource.id, { spec: { ...f.declaration, files: { ...f.declaration.files, 'hooks/main.cjs': contextHook + '\n// new code' } } });
    const next = await f.p.resources.publish(f.user.id, f.resource.id, 'public');
    assert.notEqual(next.digest, f.digest);
    f.trusted.push(next.digest);
    assert.throws(() => f.p.resources.resolve(f.user.id, [{ id: f.resource.id, revision: 2 }], {}), { code: 'plugin_trust_required' });
    const first = f.instance(), run = f.p.runs.create(f.user.id, { instanceId: first.id, input: 'old version' });
    assert.equal((await f.p.runs.wait(f.user.id, run.id, 5000)).status, 'succeeded');
  } finally { await f.close(); }
});

for (const [name, script, controls] of [
  ['deny', `process.stdin.resume(); process.stdin.on('end',()=>console.log(JSON.stringify({decision:'block',reason:'policy denied'})));`, {}],
  ['timeout', `process.stdin.resume(); setInterval(()=>{},100);`, { timeout: 0.2 }],
] as const) {
  test(`native Hook ${name} fails the Run before any model call`, async () => {
    const f = await fixture(script, controls);
    try {
      const run = f.p.runs.create(f.user.id, { instanceId: f.instance().id, input: 'hello' });
      const done = await f.p.runs.wait(f.user.id, run.id, 5000);
      assert.equal(done.status, 'failed', JSON.stringify(done));
      assert.equal(f.requests.length, 0);
    } finally { await f.close(); }
  });
}

test('revoking a resource aborts only its active Hook and cleans the native child process', async () => {
  const f = await fixture(`process.stdin.resume(); process.stdin.on('end',()=>{
    require('node:fs').writeFileSync('hook-started.json',JSON.stringify({pid:process.pid})); setInterval(()=>{},100);
  });`);
  let pid: number | undefined;
  try {
    const run = f.p.runs.create(f.user.id, { instanceId: f.instance().id, input: 'wait' });
    const marker = join(f.root, f.user.id, run.sessionId, 'hook-started.json');
    const until = Date.now() + 5000;
    while (!pid && Date.now() < until) {
      try { pid = (JSON.parse(await readFile(marker, 'utf8')) as { pid: number }).pid; } catch { await delay(10); }
    }
    assert.ok(pid, 'real Hook child must be running before revocation');
    f.p.resources.revoke(f.user.id, f.resource.id, 1);
    const done = await f.p.runs.wait(f.user.id, run.id, 5000);
    assert.equal(done.status, 'cancelled', JSON.stringify(done));
    assert.equal(f.requests.length, 0);
    assert.throws(() => process.kill(pid!, 0), /ESRCH/);
  } finally { await f.close(); }
});
