import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlatform } from './platform';
import { defineWebhookNotification } from './connectors';
import { ApiError } from './errors';

async function setup(databasePath = ':memory:') {
  const requests: { path: string; authorization?: string; body: unknown }[] = [];
  let reply = 'ok', execution = 'invalid-output';
  let arrived: (() => void) | undefined;
  const server = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url!, authorization: req.headers.authorization, body: JSON.parse(raw) });
    arrived?.();
    if (reply === 'disconnect') { res.destroy(); return; }
    if (reply === 'hold') return;
    if (reply === 'redirect') { res.writeHead(302, { location: '/elsewhere' }).end(); return; }
    res.writeHead(204).end();
  })().catch(() => res.destroy()); }).listen(0, '127.0.0.1');
  await once(server, 'listening'); server.unref();
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const options = { databasePath, publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(7), network: { allowedPrivateOrigins: [origin] },
    executor: { async execute(request: import('./execution').ExecutionRequest, emit: Parameters<import('./execution').RunExecutor['execute']>[1]) {
      if (execution === 'timeout') await new Promise<void>((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
      if (execution === 'budget') throw new ApiError('budget_exceeded', 422, 'synthetic-model-secret must not leave the platform');
      if (execution === 'unknown-code') throw new ApiError('synthetic-secret-error-code', 422, 'private exception');
      if (execution === 'stream') for (const type of ['text_delta', 'thinking_delta']) {
        emit({ type, delta: 'echo:synthetic-' }); emit({ type, delta: 'notify-secret!' });
      }
      return { text: execution === 'success' ? '{"ok":true}' : 'invalid JSON synthetic-input-secret', messages: [], usage: { inputTokens: 1, outputTokens: 1 } };
    } } } satisfies Parameters<typeof createPlatform>[0];
  let p = createPlatform(options);
  const close = async () => { await p.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
  try {
    const owner = await p.identity.createUser('notify-owner', 'synthetic-password-123');
    const other = await p.identity.createUser('notify-other', 'synthetic-password-123');
    const resource = await p.resources.create(owner.id, { name: 'notify', description: '', spec: defineWebhookNotification({ name: 'notify', baseURL: origin, path: 'notify' }) });
    await p.resources.publish(owner.id, resource.id, 'private');
    const credential = p.toolConnections.create(owner.id, { name: 'notify', origin, headers: { authorization: 'Bearer synthetic-notify-secret' } });
    const agent = p.agents.create(owner.id, { name: 'task', description: '', definition: {
      instructions: 'Return a structured result', inputSchema: { type: 'object' }, outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }, capabilities: [], resources: [],
    } });
    p.agents.publish(owner.id, agent.id, 'private');
    const model = p.connections.create(owner.id, { name: 'model', baseURL: 'https://llm.example/v1', model: 'model', protocol: 'openai-chat', apiKey: 'synthetic-model-secret', capabilities: [] });
    const configuration = { resource: { id: resource.id, revision: 1 }, connectionId: credential.id };
    const instance = p.instances.create(owner.id, { name: 'instance', agentId: agent.id, connectionId: model.id, failureNotification: configuration });
    const start = (key?: string, tokenId?: string) => p.runs.create(owner.id, { instanceId: instance.id, input: { prompt: 'synthetic-input-secret' }, timeoutMs: 100 }, key, tokenId);
    const fail = async () => { const run = start(); return p.runs.wait(owner.id, run.id); };
    return { get p() { return p; }, owner, other, agent, model, instance, resource, credential, configuration, requests, start, fail, close,
      execution(value: string) { execution = value; }, reply(value: string) { reply = value; },
      async held() { reply = 'hold'; const ready = new Promise<void>(resolve => { arrived = resolve; }); return ready; },
      async restart() { await p.close(); p = createPlatform(options); },
    };
  } catch (error) { await close(); throw error; }
}

test('host failure notifications require personal opt-in, use own credentials and never depend on a model tool call', async () => {
  const s = await setup();
  try {
    const run = await s.fail();
    assert.equal(run.status, 'failed'); assert.equal(run.error?.code, 'invalid_output');
    assert.equal(run.failureNotification?.status, 'pending');
    await s.p.notifications.flush();
    assert.equal(s.p.runs.get(s.owner.id, run.id).failureNotification?.status, 'sent');
    assert.equal(s.requests.length, 1);
    assert.equal(s.requests[0]!.authorization, 'Bearer synthetic-notify-secret');
    assert.deepEqual(s.requests[0]!.body, { title: 'Agent execution failed', body: 'invalid_output', data: { runId: run.id, instanceId: run.instanceId, agentId: run.agentId, status: 'failed', errorCode: 'invalid_output' } });
    assert.ok(!JSON.stringify(s.requests[0]!.body).includes('secret'));
    assert.throws(() => s.p.runs.get(s.other.id, run.id), { code: 'not_found' });
    await s.p.notifications.flush(); assert.equal(s.requests.length, 1);
    s.execution('success');
    const success = await s.fail(); assert.equal(success.status, 'succeeded');
    await s.p.notifications.flush(); assert.equal(s.requests.length, 1);
    s.p.instances.update(s.owner.id, s.instance.id, { failureNotification: null });
    s.execution('invalid-output');
    const disabled = await s.fail(); assert.equal(disabled.failureNotification, undefined);
    await s.p.notifications.flush(); assert.equal(s.requests.length, 1);
  } finally { await s.close(); }
});

test('host notification configuration rejects foreign credentials/resources and unsupported tools before I/O', async () => {
  const s = await setup();
  try {
    const foreign = s.p.toolConnections.create(s.other.id, { name: 'other', origin: s.credential.origin, headers: { authorization: 'Bearer synthetic-other-secret' } });
    assert.throws(() => s.p.instances.update(s.owner.id, s.instance.id, { failureNotification: { ...s.configuration, connectionId: foreign.id } }), { code: 'not_found' });
    const read = await s.p.resources.create(s.owner.id, { name: 'read', description: '', spec: { kind: 'http', name: 'read', baseURL: s.credential.origin, path: 'read', method: 'GET', inputSchema: { type: 'object' }, sideEffects: 'read' } });
    await s.p.resources.publish(s.owner.id, read.id, 'private');
    assert.throws(() => s.p.instances.update(s.owner.id, s.instance.id, { failureNotification: { resource: { id: read.id, revision: 1 } } }), { code: 'invalid_failure_notification' });
    assert.throws(() => s.p.instances.update(s.other.id, s.instance.id, { failureNotification: null }), { code: 'not_found' });
    assert.equal(s.requests.length, 0);
  } finally { await s.close(); }
});

test('platform timeout and budget failures are notified with fixed metadata instead of exception messages or task data', async () => {
  const s = await setup();
  try {
    for (const [mode, code] of [['timeout', 'timeout'], ['budget', 'budget_exceeded']]) {
      s.execution(mode!); const run = await s.fail();
      assert.equal(run.status, 'failed'); assert.equal(run.error?.code, code);
      await s.p.notifications.flush();
      assert.equal(s.p.runs.get(s.owner.id, run.id).failureNotification?.status, 'sent');
      assert.equal((s.requests.at(-1)!.body as { body: string }).body, code);
    }
    assert.ok(!JSON.stringify(s.requests.map(request => request.body)).includes('secret'));
  } finally { await s.close(); }
});

test('revocation, credential rotation, explicit notification changes and application-token revocation suppress pending delivery', async () => {
  for (const revoke of ['resource', 'credential', 'configuration', 'token']) {
    const s = await setup();
    try {
      const application = s.p.tokens.create(s.owner.id, { name: 'caller', agentIds: [s.agent.id], scopes: ['runs:write'], expiresInDays: 1 });
      const started = s.start(undefined, application.item.id), run = await s.p.runs.wait(s.owner.id, started.id);
      if (revoke === 'resource') s.p.resources.revoke(s.owner.id, s.resource.id, 1);
      if (revoke === 'credential') s.p.toolConnections.update(s.owner.id, s.credential.id, { headers: { authorization: 'Bearer rotated' } });
      if (revoke === 'configuration') s.p.instances.update(s.owner.id, s.instance.id, { failureNotification: null });
      if (revoke === 'token') s.p.tokens.revoke(s.owner.id, application.item.id);
      await s.p.notifications.flush();
      assert.equal(s.requests.length, 0, revoke);
      assert.equal(s.p.runs.get(s.owner.id, run.id).failureNotification?.status, 'skipped', revoke);
      assert.equal(s.p.runs.get(s.owner.id, run.id).status, 'failed');
    } finally { await s.close(); }
  }
});

test('pending notifications resume after restart, but a possibly sent delivery is uncertain and never retried', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-notification-'));
  const s = await setup(join(root, 'db.sqlite'));
  try {
    const pending = await s.fail(); await s.restart(); await s.p.notifications.flush();
    assert.equal(s.requests.length, 1);
    assert.equal(s.p.runs.get(s.owner.id, pending.id).failureNotification?.status, 'sent');
    const interrupted = await s.fail();
    s.p.db.prepare("UPDATE runs SET snapshot = json_set(snapshot, '$.failureNotification.status', 'sending') WHERE id = ?").run(interrupted.id);
    await s.restart(); await s.p.notifications.flush();
    assert.equal(s.p.runs.get(s.owner.id, interrupted.id).failureNotification?.status, 'uncertain');
    assert.equal(s.requests.length, 1);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test('ambiguous notification writes and redirects do not retry or change the failed Run result', async () => {
  const s = await setup();
  try {
    for (const reply of ['disconnect', 'redirect']) {
      s.reply(reply); const run = await s.fail();
      await s.p.notifications.flush(); await s.p.notifications.flush();
      const current = s.p.runs.get(s.owner.id, run.id);
      assert.equal(current.status, 'failed');
      assert.equal(current.failureNotification?.status, 'uncertain');
    }
    assert.equal(s.requests.length, 2); assert.ok(s.requests.every(request => request.path === '/notify'));
  } finally { await s.close(); }
});

test('shutdown aborts and waits for owned notification I/O without replaying an uncertain write', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-notification-close-'));
  const s = await setup(join(root, 'db.sqlite'));
  try {
    const run = await s.fail(), arrived = s.held();
    const flushing = s.p.notifications.flush(); await arrived;
    await s.p.close(); await flushing;
    await s.restart(); await s.p.notifications.flush();
    assert.equal(s.p.runs.get(s.owner.id, run.id).failureNotification?.status, 'uncertain');
    assert.equal(s.requests.length, 1);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test('concurrent notification flushes and idempotent Run retries send one failure only', async () => {
  const s = await setup();
  try {
    const first = s.start('one-failure'), duplicate = s.start('one-failure');
    assert.equal(duplicate.id, first.id);
    await s.p.runs.wait(s.owner.id, first.id);
    await Promise.all(Array.from({ length: 8 }, () => s.p.notifications.flush()));
    assert.equal(s.requests.length, 1);
  } finally { await s.close(); }
});

test('failure notification capacity is reserved before execution and does not create an orphan Session on rejection', async () => {
  const s = await setup();
  try {
    s.reply('hold');
    for (let i = 0; i < 32; i++) await s.fail();
    const before = s.p.sessions.page(s.owner.id).items.length;
    assert.throws(() => s.start(), { code: 'notification_limit' });
    assert.equal(s.p.sessions.page(s.owner.id).items.length, before);
  } finally { await s.close(); }
});

test('notification credential revocation aborts an in-flight transport but never claims that an external write was undone', async () => {
  const s = await setup();
  try {
    const run = await s.fail(), arrived = s.held();
    const flushing = s.p.notifications.flush(); await arrived;
    s.p.toolConnections.update(s.owner.id, s.credential.id, { enabled: false });
    await flushing;
    assert.equal(s.p.runs.get(s.owner.id, run.id).failureNotification?.status, 'uncertain');
    await s.p.notifications.flush(); assert.equal(s.requests.length, 1);
  } finally { await s.close(); }
});

test('disabling then restoring the same notification configuration cannot resurrect old pending or queued deliveries', async () => {
  const s = await setup();
  try {
    const failed = await s.fail();
    s.p.instances.update(s.owner.id, s.instance.id, { failureNotification: null });
    s.p.instances.update(s.owner.id, s.instance.id, { failureNotification: s.configuration });
    await s.p.notifications.flush();
    assert.equal(s.requests.length, 0);
    assert.equal(s.p.runs.get(s.owner.id, failed.id).failureNotification?.status, 'skipped');
    s.execution('timeout');
    const queued = s.start();
    s.p.instances.update(s.owner.id, s.instance.id, { failureNotification: null });
    s.p.instances.update(s.owner.id, s.instance.id, { failureNotification: s.configuration });
    await s.p.runs.wait(s.owner.id, queued.id);
    await s.p.notifications.flush();
    assert.equal(s.requests.length, 0);
    assert.equal(s.p.runs.get(s.owner.id, queued.id).failureNotification?.status, 'skipped');
  } finally { await s.close(); }
});

test('notification-only credentials are redacted across text and thinking chunks as well as ordinary events', async () => {
  const s = await setup();
  try {
    s.execution('stream');
    const run = await s.fail(), events = s.p.runs.events(s.owner.id, run.id);
    for (const type of ['text_delta', 'thinking_delta']) {
      const text = events.filter(event => event.type === type).map(event => (event.data as { delta: string }).delta).join('');
      assert.equal(text, 'echo:[REDACTED]!');
    }
    assert.ok(!JSON.stringify(events).includes('synthetic-notify-secret'));
  } finally { await s.close(); }
});

test('two users sharing a notification resource and Agent send concurrent failures with separate personal credentials', async () => {
  const s = await setup();
  try {
    s.p.resources.grant(s.owner.id, s.resource.id, s.other.id, true);
    s.p.agents.publish(s.owner.id, s.agent.id, 'public');
    const credential = s.p.toolConnections.create(s.other.id, { name: 'other', origin: s.credential.origin, headers: { authorization: 'Bearer synthetic-other-secret' } });
    const model = s.p.connections.create(s.other.id, { name: 'other', baseURL: 'https://llm.example/v1', model: 'other', protocol: 'openai-chat', apiKey: 'synthetic-other-model', capabilities: [] });
    const instance = s.p.instances.create(s.other.id, { name: 'other', agentId: s.agent.id, connectionId: model.id, failureNotification: { ...s.configuration, connectionId: credential.id } });
    const own = s.start(), other = s.p.runs.create(s.other.id, { instanceId: instance.id, input: {}, timeoutMs: 100 });
    await Promise.all([s.p.runs.wait(s.owner.id, own.id), s.p.runs.wait(s.other.id, other.id)]);
    await s.p.notifications.flush();
    assert.equal(s.requests.length, 2);
    assert.deepEqual(new Map(s.requests.map(request => [(request.body as { data: { runId: string } }).data.runId, request.authorization])),
      new Map([[own.id, 'Bearer synthetic-notify-secret'], [other.id, 'Bearer synthetic-other-secret']]));
    assert.throws(() => s.p.runs.get(s.owner.id, other.id), { code: 'not_found' });
  } finally { await s.close(); }
});

test('normal publication preserves pending notification revisions, disabling invalidates them, and unknown error codes stay private', async () => {
  const s = await setup();
  try {
    const old = await s.fail();
    await s.p.resources.publish(s.owner.id, s.resource.id, 'private');
    await s.p.notifications.flush();
    assert.equal(s.p.runs.get(s.owner.id, old.id).failureNotification?.resource.revision, 1);
    assert.equal(s.p.runs.get(s.owner.id, old.id).failureNotification?.status, 'sent');
    const disabled = await s.fail();
    s.p.resources.update(s.owner.id, s.resource.id, { enabled: false });
    s.p.resources.update(s.owner.id, s.resource.id, { enabled: true });
    await s.p.notifications.flush();
    assert.equal(s.p.runs.get(s.owner.id, disabled.id).failureNotification?.status, 'skipped');
    assert.equal(s.requests.length, 1);
    s.execution('unknown-code');
    await s.fail(); await s.p.notifications.flush();
    assert.equal((s.requests.at(-1)!.body as { body: string }).body, 'execution_failed');
    assert.ok(!JSON.stringify(s.requests).includes('synthetic-secret-error-code'));
  } finally { await s.close(); }
});
