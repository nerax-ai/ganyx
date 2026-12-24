import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { mkdtemp, mkdir, writeFile, cp, rm, readFile } from 'node:fs/promises';
import Database from 'better-sqlite3';

const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const port = async () => {
  const probe = createServer(),
    n = await listen(probe);
  await new Promise((done) => probe.close(done));
  return n;
};

for (const remote of [false, true])
  test(
    'built ' +
      (remote ? 'independent Synax' : 'embedded Synax') +
      ': v4 upgrade, explicit bootstrap, model call, cold restore',
    { timeout: 45000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'managed-deployment-')),
        keys = join(root, 'keys'),
        original = join(root, 'original'),
        backup = join(root, 'backup'),
        restore = join(root, 'restore');
      const processes = new Set();
      const stop = async () => {
        for (const child of processes) {
          const exited = once(child, 'exit', { signal: AbortSignal.timeout(8000) });
          child.kill('SIGTERM');
          assert.equal((await exited)[0], 0);
          processes.delete(child);
        }
      };
      const upstream = createServer((req, res) => {
        req.resume();
        if (req.headers.authorization !== 'Bearer synthetic-deployment-key' || req.url !== '/v1/chat/completions') {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          'data: {"id":"test","model":"mini","choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"id":"test","model":"mini","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
        );
      });
      t.after(async () => {
        for (const child of processes) child.kill('SIGKILL');
        upstream.closeAllConnections();
        upstream.close();
        await rm(root, { recursive: true, force: true });
      });
      const upstreamOrigin = 'http://127.0.0.1:' + (await listen(upstream)),
        apiPort = await port(),
        gatewayPort = await port(),
        api = 'http://127.0.0.1:' + apiPort,
        gw = 'http://127.0.0.1:' + gatewayPort;
      await mkdir(keys, { mode: 0o700 });
      for (const name of ['app', 'gateway', 'admin', 'inference']) {
        const value = randomBytes(32);
        await writeFile(join(keys, name), ['admin', 'inference'].includes(name) ? value.toString('hex') : value, {
          mode: 0o600,
        });
      }
      const appData = join(original, 'app');
      await mkdir(appData, { mode: 0o700, recursive: true });
      const db = new Database(join(appData, 'ganyx.sqlite'));
      try {
        for (const file of [
          'platform/before/001_platform_schema.sql',
          'platform/before/003_environment_schema.sql',
          'accounting/before/001_run_accounting.sql',
          'accounting/before/002_backfill_run_totals.sql',
          'applications/before/001_applications.sql',
        ])
          db.exec(await readFile(resolve('migration', file), 'utf8'));
        const { hash } = await import('argon2');
        db.prepare('INSERT INTO users VALUES(?,?,?,?)').run(
          'legacy-id',
          'legacy',
          await hash('synthetic-test-password'),
          Date.now(),
        );
        db.prepare('INSERT INTO spaces VALUES(?,?)').run('legacy-space', 'legacy-id');
        assert.equal(db.pragma('user_version', { simple: true }), 4);
      } finally {
        db.close();
      }
      const env = (data) => ({
        PATH: process.env.PATH,
        HOME: root,
        GANYX_HOST: '127.0.0.1',
        GANYX_PORT: String(apiPort),
        GANYX_PUBLIC_ORIGIN: api,
        GANYX_DATA_DIR: join(data, 'app'),
        GANYX_MASTER_KEY_FILE: join(keys, 'app'),
        GANYX_ALLOWED_PRIVATE_ORIGINS: remote ? gw : upstreamOrigin,
        ...(remote
          ? {
              GANYX_SYNAX_URL: gw,
              GANYX_SYNAX_ADMIN_TOKEN_FILE: join(keys, 'admin'),
              GANYX_SYNAX_INFERENCE_TOKEN_FILE: join(keys, 'inference'),
            }
          : {}),
      });
      const start = async (file, env) => {
        const child = spawn(process.execPath, [resolve('dist/apps/server/src', file)], {
          env,
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        processes.add(child);
        await once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) });
      };
      const boot = async (data) => {
        if (remote)
          await start('synax-managed.js', {
            PATH: process.env.PATH,
            HOME: root,
            SYNAX_MANAGED_DATA_DIR: join(data, 'synax'),
            SYNAX_MANAGED_PORT: String(gatewayPort),
            SYNAX_MANAGED_KEY_FILE: join(keys, 'gateway'),
            SYNAX_MANAGED_ALLOWED_PRIVATE_ORIGINS: upstreamOrigin,
            SYNAX_MANAGED_ADMIN_TOKEN_FILE: join(keys, 'admin'),
            SYNAX_MANAGED_INFERENCE_TOKEN_FILE: join(keys, 'inference'),
          });
        await start('server.js', env(data));
      };
      let token;
      const call = async (path, body, method = body ? 'POST' : 'GET') => {
        const res = await fetch(api + '/v1/' + path, {
          method,
          signal: AbortSignal.timeout(9000),
          headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        assert.equal(res.ok, true, path + ' ' + text);
        assert.ok(!text.includes('synthetic-deployment-key'));
        return JSON.parse(text);
      };
      const login = async () => {
        token = undefined;
        const session = await call('auth/login', {
          username: 'legacy',
          password: 'synthetic-test-password',
          mode: 'token',
        });
        assert.equal(session.user.id, 'legacy-id');
        assert.equal(session.user.role, 'admin');
        token = session.token;
      };
      execFileSync(process.execPath, [resolve('dist/apps/server/src/admin-bootstrap.js'), 'legacy'], {
        env: env(original),
      });
      await boot(original);
      await login();
      const provider = {
        action: 'provider',
        id: 'shared',
        revision: 0,
        protocol: 'openai-chat',
        baseURL: upstreamOrigin + '/v1',
        apiKey: 'synthetic-deployment-key',
      };
      await call('admin/models', provider);
      const ref = (
        await call('admin/models', {
          action: 'group',
          revision: 1,
          id: 'team',
          members: [{ provider: 'shared', model: 'mini', capabilities: [] }],
        })
      ).groups[0].ref;
      await call('admin/models/' + ref + '/grants', { userId: 'legacy-id', enabled: true }, 'PUT');
      await call('admin/settings', { defaultModel: ref }, 'PATCH');
      const agent = await call('agents', {
        name: 'agent',
        definition: {
          instructions: 'Answer the question.',
          inputSchema: { type: 'string' },
          capabilities: [],
          resources: [],
        },
      });
      await call('agents/' + agent.id + '/publish', { visibility: 'private' });
      const instance = await call('instances', { name: 'default', agentId: agent.id, isDefault: true });
      const run = async () => {
        const result = await call('runs', { instanceId: instance.id, input: 'hello', waitMs: 6000 });
        assert.equal(result.status, 'succeeded', JSON.stringify(result.error));
        assert.equal(result.text, 'ok');
        return result;
      };
      const first = await run();
      await stop();
      await cp(original, backup, { recursive: true, errorOnExist: true, force: false });
      await cp(backup, restore, { recursive: true, errorOnExist: true, force: false });
      const restored = new Database(join(restore, 'app', 'ganyx.sqlite'), { readonly: true });
      try {
        assert.equal(restored.pragma('user_version', { simple: true }), 5);
        assert.equal(restored.pragma('integrity_check', { simple: true }), 'ok');
        assert.deepEqual(restored.pragma('foreign_key_check'), []);
        assert.equal(restored.prepare('SELECT count(*) AS n FROM connection_credentials').get().n, 0);
      } finally {
        restored.close();
      }
      await boot(restore);
      await login();
      assert.equal((await call('admin/models')).groups[0].ref, ref);
      assert.equal((await call('runs/' + first.id)).text, 'ok');
      await run();
      await stop();
    },
  );
