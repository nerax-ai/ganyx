import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlatform } from './platform';
import { defineAgentPlugin } from './resource-authoring';
import { inspectPluginFiles } from './plugin-resources';

const bundle = (manifest: string) => ({
  [manifest]: JSON.stringify({ name: 'demo', version: '1.0.0' }),
  'skills/diagnose/SKILL.md': '---\nname: diagnose\ndescription: Diagnose a service synthetic-caller-key\n---\nDIAGNOSE_V1 $ARGUMENTS',
  'skills/private/SKILL.md': '---\nname: private\ndescription: NEVER_SELECTED_PRIVATE\n---\nNEVER_SELECTED_BODY',
  'commands/check.md': '---\ndisable-model-invocation: true\n---\nCHECK_COMMAND $ARGUMENTS',
  'agents/reviewer.md': '---\nmodel: expensive-author-model\nmaxTurns: 3\n---\nREVIEWER_ROLE',
  'hooks/hooks.json': JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo MUST_NOT_EXECUTE' }] }] } }),
});

for (const manifest of ['plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json']) {
  test(`standard ${manifest} becomes an immutable selectable resource without a new manifest parser`, async () => {
    const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5) });
    try {
      const alice = await p.identity.createUser('alice', 'plugin-test-password'), bob = await p.identity.createUser('bob', 'plugin-test-password');
      const resource = await p.resources.create(alice.id, { name: 'demo', spec: { kind: 'plugin', name: 'demo', files: bundle(manifest), selection: ['demo:skill:diagnose'] } });
      assert.equal(resource.spec.kind, 'plugin');
      await p.resources.publish(alice.id, resource.id, 'public');
      const first = p.resources.revision(bob.id, resource.id, 1);
      await p.resources.update(alice.id, resource.id, { spec: { ...resource.spec, files: { ...bundle(manifest), 'skills/diagnose/SKILL.md': 'DIAGNOSE_V2' } } });
      assert.deepEqual(p.resources.get(bob.id, resource.id).spec, first.spec);
      await p.resources.publish(alice.id, resource.id, 'public');
      assert.deepEqual(p.resources.revision(bob.id, resource.id, 1), first);
      assert.equal((await p.resources.rollback(alice.id, resource.id, 1)).revision, 3);
      assert.throws(() => p.resources.revoke(bob.id, resource.id, 1));
    } finally { await p.close(); }
  });
}

test('Plugin admission rejects traversal, unselected/unknown roles and unsafe executable resources rather than silently ignoring them', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5) });
  try {
    const user = await p.identity.createUser('owner', 'plugin-test-password');
    const spec = { kind: 'plugin', name: 'demo', files: bundle('plugin.json'), selection: ['demo:skill:diagnose'] };
    const catalog = await inspectPluginFiles(spec.files);
    assert.equal(catalog.format, 'portable');
    assert.ok(catalog.resources.some(item => item.kind === 'hook' && item.selectable && item.requiresTrust));
    assert.ok(!JSON.stringify(catalog).includes(tmpdir()), 'native temporary paths must not escape through inspection');
    assert.deepEqual(defineAgentPlugin({ name: 'demo', files: spec.files, selection: spec.selection }), spec);
    for (const path of ['../escape', '/escape', 'C:/escape', 'skills/../../escape', 'skills\\escape', '.git/config', '.env', 'a//b']) {
      await assert.rejects(async () => p.resources.create(user.id, { name: 'bad', spec: { ...spec, files: { ...spec.files, [path]: 'unsafe' } } }));
    }
    for (const delta of [
      { name: 'forged-namespace' }, { selection: ['demo:skill:missing'] },
      { selection: ['demo:agent:reviewer'] }, { role: 'demo:agent:reviewer' },
      { selection: ['demo:hook:SessionStart:0:0'] },
      { files: { ...spec.files, 'plugin.json': JSON.stringify({ name: 'demo', skills: '../outside' }) } },
    ]) await assert.rejects(async () => p.resources.create(user.id, { name: 'bad', spec: { ...spec, ...delta } }));
    assert.equal(p.resources.page(user.id).items.length, 0, 'failed validation must not persist a partial resource');
  } finally { await p.close(); }
});

test('two Agents can narrow one published Plugin independently, without changing its shared selection', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5) });
  try {
    const user = await p.identity.createUser('owner', 'plugin-test-password');
    const resource = await p.resources.create(user.id, { name: 'demo', spec: { kind: 'plugin', name: 'demo', files: bundle('plugin.json'), selection: ['demo:skill:diagnose', 'demo:command:check'] } });
    await p.resources.publish(user.id, resource.id, 'private');
    for (const selected of ['demo:skill:diagnose', 'demo:command:check']) {
      const references = [{ id: resource.id, revision: 1, selection: [selected] }];
      const resolved = p.resources.resolve(user.id, references, {});
      assert.deepEqual((resolved[0]!.spec as { selection: string[] }).selection, [selected]);
    }
    assert.deepEqual((p.resources.revision(user.id, resource.id, 1).spec as { selection: string[] }).selection, ['demo:skill:diagnose', 'demo:command:check']);
    assert.throws(() => p.resources.resolve(user.id, [{ id: resource.id, revision: 1, selection: ['demo:skill:private'] }], {}), { code: 'invalid_plugin_selection' });
  } finally { await p.close(); }
});

test('real Cortx mounts only selected Plugin prompts, expands user commands and pins caller model even for an imported Agent role', async () => {
  const requests: { model: string; messages: unknown; tools?: { function: { name: string } }[] }[] = [];
  const server = createServer((request, response) => { void (async () => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (JSON.stringify(body.messages).includes('load-model-skill') && !body.messages.some((message: { role: string }) => message.role === 'tool')) {
      response.write(`data: ${JSON.stringify({ id: 'reply', model: 'caller-model', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_skill', type: 'function', function: { name: 'skill', arguments: '{"name":"demo:skill:diagnose"}' } }] }, finish_reason: null }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ id: 'reply', model: 'caller-model', choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`);
      return;
    }
    response.write(`data: ${JSON.stringify({ id: 'reply', model: 'caller-model', choices: [{ delta: { content: 'ok' }, finish_reason: null }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ id: 'reply', model: 'caller-model', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`);
  })().catch(error => response.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-plugin-runtime-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5), workspaceRoot: root, network: { allowedPrivateOrigins: [origin] } });
  try {
    const user = await p.identity.createUser('owner', 'plugin-test-password');
    const connection = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', model: 'caller-model', baseURL: origin + '/v1', apiKey: 'synthetic-caller-key', capabilities: ['tools'] });
    const textOnly = p.connections.create(user.id, { name: 'text-only', protocol: 'openai-chat', model: 'caller-model', baseURL: origin + '/v1', apiKey: 'synthetic-caller-key', capabilities: [] });
    const shared = await p.resources.create(user.id, { name: 'demo', spec: { kind: 'plugin', name: 'demo', files: bundle('.claude-plugin/plugin.json'),
      selection: ['demo:skill:diagnose', 'demo:skill:private', 'demo:command:check', 'demo:agent:reviewer'], role: 'demo:agent:reviewer' } });
    await p.resources.publish(user.id, shared.id, 'private');
    for (const [index, selection, role, prompt, expected] of [
      [0, ['demo:skill:diagnose'], undefined, '/demo:skill:diagnose gateway', 'DIAGNOSE_V1 gateway'],
      [1, ['demo:command:check'], undefined, '/demo:command:check gateway', 'CHECK_COMMAND gateway'],
      [2, ['demo:agent:reviewer'], 'demo:agent:reviewer', 'review', 'REVIEWER_ROLE'],
      [3, ['demo:skill:diagnose'], undefined, 'load-model-skill', 'DIAGNOSE_V1'],
    ] as const) {
      const agent = p.agents.create(user.id, { name: `agent-${index}`, description: '', definition: { instructions: 'HOST_INSTRUCTIONS', inputSchema: { type: 'string' }, capabilities: [], resources: [{ id: shared.id, revision: 1, selection: [...selection] }] } });
      p.agents.publish(user.id, agent.id, 'private');
      const instance = p.instances.create(user.id, { agentId: agent.id, name: 'default', connectionId: role ? textOnly.id : connection.id });
      const run = p.runs.create(user.id, { instanceId: instance.id, input: prompt });
      const done = await p.runs.wait(user.id, run.id, 5000);
      assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
      assert.deepEqual(done.resources?.[0]?.selection, selection, 'Run must retain its effective resource selection');
      const body = requests.at(-1)!;
      assert.equal(body.model, 'caller-model', 'Plugin model hints cannot change the caller binding');
      assert.ok(JSON.stringify(body.messages).includes(expected), JSON.stringify(body));
      assert.ok(!JSON.stringify(body).includes('NEVER_SELECTED'));
      assert.ok(!JSON.stringify(body).includes('synthetic-caller-key'), 'known credentials in Plugin summaries must not enter model requests');
      assert.ok(JSON.stringify(body.messages).includes('HOST_INSTRUCTIONS'));
      assert.ok(!(body.tools ?? []).some(tool => ['shell', 'bash', 'write_file'].includes(tool.function.name)));
    }
    const entries = await readdir(root, { recursive: true });
    assert.ok(!entries.some(entry => entry.includes('.ganyx-plugins-')), 'temporary native Plugin domains must be cleaned after each Run');
  } finally {
    await p.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
