import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlatform } from './platform';

test('explicit administrator only; disable invalidates sessions and protects last administrator', async () => {
  const p = createPlatform({
    databasePath: ':memory:',
    masterKey: new Uint8Array(32),
    publicOrigin: 'http://localhost',
  });
  try {
    const first = await p.identity.createUser('first', 'password-12345');
    const admin = await p.identity.createUser('operator', 'password-12345');
    const session = p.identity.createSession(first.id);
    assert.throws(() => p.admin.assert(first.id));
    p.identity.bootstrapAdmin(admin.id);
    assert.throws(() => p.identity.bootstrapAdmin(first.id));
    assert.throws(() => p.admin.changeUser(admin.id, admin.id, { enabled: false }));
    assert.throws(() => p.admin.changeUser(admin.id, admin.id, { role: 'user' }));
    p.admin.changeUser(admin.id, first.id, { enabled: false });
    assert.equal(p.identity.resolveSession(session.token), null);
    assert.equal(await p.identity.authenticate('first', 'password-12345'), null);
    p.admin.changeUser(admin.id, first.id, { enabled: true, role: 'admin' });
    assert.equal(p.identity.resolveSession(session.token), null);
    p.admin.changeUser(first.id, admin.id, { role: 'user' });
    assert.throws(() => p.admin.assert(admin.id));
  } finally {
    await p.close();
  }
});

import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { serve } from '@hono/node-server';
import { ManagedGateway, gatewayHandler } from '@synax-ai/server';
import { createApp } from './app';
import { managedProvider } from './model-provider';

for (const mode of ['embedded', 'remote'] as const)
  test('managed models: authenticated APIs, real Cortx, key rotation, ACL and restart (' + mode + ')', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'platform-models-'));
    const masterKey = randomBytes(32);
    const calls: string[] = [];
    const upstream = createServer((req, res) => {
      let body = '';
      req.on('data', (b) => {
        body += b;
      });
      req.on('end', () => {
        if (req.url !== '/v1/chat/completions' || JSON.parse(body).model !== 'chat-small') {
          res.writeHead(400).end();
          return;
        }
        calls.push(req.headers.authorization!);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [delta, reason] of [
          [{ content: 'managed answer' }, null],
          [{}, 'stop'],
        ])
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'test',
                model: 'chat-small',
                choices: [{ delta, finish_reason: reason }],
                ...(reason ? { usage: { prompt_tokens: 11, completion_tokens: 6 } } : {}),
              }) +
              '\n\n',
          );
        res.end('data: [DONE]\n\n');
      });
    }).listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const origin = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
    const tokens = { admin: randomBytes(32).toString('hex'), inference: randomBytes(32).toString('hex') };
    const file = join(dir, 'synax-models.bin');
    const host =
      mode === 'remote'
        ? new ManagedGateway({
            file,
            key: randomBytes(32),
            provider: managedProvider({ allowedPrivateOrigins: [origin] }),
          })
        : undefined;
    const gateway = host ? serve({ hostname: '127.0.0.1', port: 0, fetch: gatewayHandler(host, tokens) }) : undefined;
    if (gateway) await once(gateway, 'listening');
    const url = 'http://127.0.0.1:' + (gateway?.address() as { port: number } | undefined)?.port;
    const open = () =>
      createPlatform({
        databasePath: join(dir, 'test.sqlite'),
        masterKey,
        publicOrigin: 'http://localhost',
        workspaceRoot: join(dir, 'workspace'),
        models: mode === 'remote' ? { mode, url, tokens } : { mode, file },
        network: { allowedPrivateOrigins: [mode === 'remote' ? url : origin] },
      });
    let p = open(),
      app = createApp(p);
    const call = async (token: string, path: string, body?: unknown, method = body ? 'POST' : 'GET', status = 200) => {
      const res = await app.request('/v1/' + path, {
        method,
        headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const raw = await res.text();
      assert.equal(res.status, status, raw);
      for (const value of [tokens.admin, tokens.inference, 'synthetic-key-one', 'synthetic-key-two'])
        assert.ok(!raw.includes(value));
      return JSON.parse(raw);
    };
    try {
      const owner = await p.identity.createUser('member', 'synthetic-test-password');
      const admin = await p.identity.createUser('operator', 'synthetic-test-password');
      p.identity.bootstrapAdmin(admin.id);
      const a = p.identity.createSession(admin.id).token,
        u = p.identity.createSession(owner.id).token;
      await call('', 'admin/models', undefined, 'GET', 401);
      await call(u, 'admin/users', undefined, 'GET', 403);
      await call(u, 'admin/models', undefined, 'GET', 403);
      await call(a, 'admin/settings', { registrationEnabled: false }, 'PATCH');
      await call('', 'auth/register', { username: 'someone', password: 'synthetic-test-password' }, 'POST', 403);
      const item = { action: 'provider', id: 'fixture', baseURL: origin + '/v1', protocol: 'openai-chat' };
      await call(a, 'admin/models', { ...item, revision: 0, apiKey: 'synthetic-key-one' });
      const view = await call(a, 'admin/models', {
        action: 'group',
        revision: 1,
        id: 'assistant',
        members: [{ provider: 'fixture', model: 'chat-small', capabilities: ['tools'] }],
      });
      const ref = view.groups[0].ref;
      assert.deepEqual(await call(u, 'platform/models'), []);
      await call(a, 'admin/settings', { defaultModel: ref }, 'PATCH');
      const agent = p.agents.create(owner.id, {
        name: 'helper',
        description: '',
        definition: { instructions: 'Answer user.', inputSchema: { type: 'string' }, capabilities: [], resources: [] },
      });
      p.agents.publish(owner.id, agent.id, 'private');
      await call(u, 'instances', { name: 'default', agentId: agent.id }, 'POST', 403);
      const grant = 'admin/models/' + ref + '/grants';
      await call(a, grant, { userId: owner.id, enabled: true }, 'PUT');
      const choices = await call(u, 'platform/models');
      assert.deepEqual(choices, [{ ref, id: 'assistant', preferred: true, ready: true }]);
      const instance = await call(u, 'instances', { name: 'default', agentId: agent.id, isDefault: true }, 'POST', 201);
      const binding = await call(u, 'connections/' + instance.connectionId);
      assert.equal(binding.protocol, 'synax');
      assert.equal(binding.baseURL, '');
      await call(u, 'connections/' + binding.id, { apiKey: 'try-overwrite' }, 'PATCH', 409);
      assert.throws(() => p.connections.resolve(admin.id, binding.id, 1));
      const run = p.runs.create(owner.id, { instanceId: instance.id, input: 'hello' });
      const done = await p.runs.wait(owner.id, run.id, 6000);
      assert.equal(
        done.status,
        'succeeded',
        JSON.stringify([done.error, await p.models.view(), p.runs.events(owner.id, run.id).map((row) => row.type)]),
      );
      assert.equal(done.text, 'managed answer');
      assert.deepEqual(calls, ['Bearer synthetic-key-one']);
      const stats = await call(a, 'admin/models');
      assert.equal(stats.groups[0].calls, 1);
      assert.equal(stats.groups[0].tokens, 17);
      assert.equal(stats.providers[0].calls, 1);
      await call(a, 'admin/models', { ...item, apiKey: 'synthetic-key-two', revision: 2 });
      await p.close();
      p = open();
      app = createApp(p);
      const application = p.applications.save(owner.id, { name: 'example', instanceIds: [instance.id] });
      const token = p.tokens.create(owner.id, {
        name: 'example',
        applicationId: application.id,
        agentIds: [agent.id],
        scopes: ['runs:write', 'runs:read'],
        expiresInDays: 1,
      });
      await call(token.token, 'admin/users', undefined, 'GET', 403);
      const apiRun = await call(
        token.token,
        'runs',
        { instanceId: instance.id, externalUserId: 'ext', input: 'hello', waitMs: 5000 },
        'POST',
        200,
      );
      assert.equal(apiRun.status, 'succeeded', JSON.stringify(apiRun.error));
      assert.deepEqual(calls, ['Bearer synthetic-key-one', 'Bearer synthetic-key-two']);
      await call(a, 'runs/' + apiRun.id, undefined, 'GET', 404);
      const apps = await call(a, 'admin/inventory/application');
      assert.equal(apps.items[0].runs, 1);
      assert.ok(!JSON.stringify(apps).includes('managed answer'));
      await call(a, 'admin/inventory/application/' + application.id, { enabled: false }, 'PATCH');
      await call(token.token, 'admin/users', undefined, 'GET', 401);
      await call(a, grant, { userId: owner.id, enabled: false }, 'PUT');
      assert.throws(() => p.runs.create(owner.id, { instanceId: instance.id, input: 'again' }));
      await call(a, 'admin/audit');
      p.agents.publish(owner.id, agent.id, 'public');
      p.agents.update(owner.id, agent.id, { name: 'unpublished-draft' });
      const inventory = await call(a, 'admin/inventory/agent');
      assert.equal(inventory.items[0].name, 'helper');
      assert.ok(!JSON.stringify(inventory).includes('unpublished-draft'));
      assert.ok(!(await readFile(file)).includes('synthetic-key-two'));
      assert.equal((p.db.prepare('SELECT count(*) n FROM connection_credentials').get() as { n: number }).n, 0);
      await call(a, grant, { userId: owner.id, enabled: true }, 'PUT');
      if (gateway) await new Promise<void>((resolve) => gateway.close(() => resolve()));
      else await call(a, 'admin/models', { revision: 3, action: 'revoke', id: 'fixture' });
      const failed = p.runs.create(owner.id, { instanceId: instance.id, input: 'must not fall back' });
      const result = await p.runs.wait(owner.id, failed.id, 6000);
      assert.equal(result.status, 'failed');
      assert.equal(result.error?.code, 'model_gateway_failed');
      assert.equal(p.runs.events(owner.id, failed.id).filter((e) => e.type === 'model_request').length, 1);
      assert.equal(calls.length, 2);
      if (!gateway) {
        await call(a, 'admin/models', { revision: 4, action: 'deleteGroup', id: 'assistant' });
        assert.equal(p.admin.settings().defaultModel, null);
        assert.equal(p.models.grants(ref).length, 0);
      }
    } finally {
      await p.close();
      gateway?.close();
      await host?.close();
      upstream.closeAllConnections();
      upstream.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
