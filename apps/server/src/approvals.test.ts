import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPlatform } from './platform';
import { createApp } from './app';
import type { RunExecutor } from './execution';

async function fixture(kind: 'approval' | 'question' = 'approval') {
  const responses: string[] = [];
  const executor: RunExecutor = { execute(request) {
    return new Promise((resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      request.setInteraction?.({ kind, prompt: 'Allow write? synthetic-approval-secret',
        context: { toolName: 'update_status', sideEffects: 'write', inputPreview: '{"value":"go"}' }, ...(kind === 'approval' ? { allowedResponses: ['yes', 'no'] } : {}),
        async answer(response) {
          responses.push(response);
          request.setInteraction?.(null);
          resolve({ text: 'finished', messages: [] });
          return true;
        } });
    });
  } };
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), executor, limits: { maxConcurrentPerUser: 1 } });
  const alice = await p.identity.createUser('approval-alice', 'approval-test-password');
  const bob = await p.identity.createUser('approval-bob', 'approval-test-password');
  const token = p.identity.createSession(alice.id).token, other = p.identity.createSession(bob.id).token;
  const agent = p.agents.create(alice.id, { name: 'approval', description: '', definition: { instructions: 'Act.', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
  p.agents.publish(alice.id, agent.id, 'private');
  const connection = p.connections.create(alice.id, { name: 'fixture', protocol: 'openai-chat', baseURL: 'https://example.com/v1', model: 'fixture', apiKey: 'synthetic-approval-secret', capabilities: [] });
  const instance = p.instances.create(alice.id, { agentId: agent.id, connectionId: connection.id, name: 'default', isDefault: true });
  const app = createApp(p);
  const call = (id: string, body: unknown, auth = token, headers: Record<string, string> = {}) => app.request(`/v1/runs/${id}/answer`, {
    method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const start = async (timeoutMs = 5000) => {
    const run = p.runs.create(alice.id, { instanceId: instance.id, input: 'write', approvalMode: 'interactive', timeoutMs });
    await new Promise(resolve => setImmediate(resolve));
    return p.runs.get(alice.id, run.id);
  };
  return { p, app, alice, bob, token, other, agent, connection, instance, responses, call, start };
}

test('approval belongs to one owner and Run, is redacted and single-use, and retains concurrency until answered', async () => {
  const { p, alice, other, agent, instance, responses, call, start } = await fixture();
  try {
    const run = await start();
    assert.equal(run.interaction?.kind, 'approval', 'an executing Run must expose its actual pending interaction');
    assert.equal(run.interaction.prompt, 'Allow write? [REDACTED]');
    assert.ok(!JSON.stringify(p.runs.events(alice.id, run.id)).includes('synthetic-approval-secret'));
    assert.throws(() => p.runs.create(alice.id, { instanceId: instance.id, input: 'parallel' }), { code: 'concurrency_exceeded' });
    const body = { requestId: run.interaction.requestId, response: 'yes' };
    assert.equal((await call(run.id, body, other)).status, 404);
    const bot = p.tokens.create(alice.id, { name: 'app', agentIds: [agent.id], scopes: ['runs:read', 'runs:write'], expiresInDays: 1 });
    assert.equal((await call(run.id, body, bot.token)).status, 403);
    assert.equal((await call(run.id, { ...body, requestId: 'stale' })).status, 409);
    assert.equal((await call(run.id, { ...body, response: 'approve-everything' })).status, 400);
    assert.equal((await call(run.id, { ...body, input: { value: 'replacement' } })).status, 400);
    assert.deepEqual(responses, []);
    const concurrent = await Promise.all([call(run.id, body), call(run.id, body)]);
    assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409]);
    assert.equal((await p.runs.wait(alice.id, run.id)).status, 'succeeded');
    assert.equal(p.runs.get(alice.id, run.id).interaction, undefined);
    assert.equal((await call(run.id, body)).status, 409);
    assert.deepEqual(responses, ['yes']);
    assert.ok(p.runs.events(alice.id, run.id).some(event => event.type === 'interaction_answered' && (event.data as { actorId: string }).actorId === alice.id));
    const next = await start();
    assert.equal((await call(next.id, body)).status, 409, 'an old approval cannot answer a new Run');
    await p.runs.cancel(alice.id, next.id);
    assert.throws(() => p.runs.create(alice.id, { instanceId: instance.id, input: 'unsafe', approvalMode: 'full-access' as 'deny' }), /Invalid option/);
  } finally { await p.close(); }
});

test('approval fails closed when its final parameter preview contains a credential', async () => {
  const { p, alice, instance } = await fixture();
  p.runs.executor.execute = async request => {
    request.setInteraction?.({ kind: 'approval', prompt: 'Allow?', context: { inputPreview: '{"value":"synthetic-approval-secret"}' }, async answer() { assert.fail('hidden parameters cannot be approved'); } });
    request.signal.throwIfAborted(); return { text: 'unexpected', messages: [] };
  };
  try {
    const run = p.runs.create(alice.id, { instanceId: instance.id, input: 'write', approvalMode: 'interactive' });
    const done = await p.runs.wait(alice.id, run.id, 5000);
    assert.equal(done.status, 'cancelled'); assert.equal(done.error?.code, 'approval_parameters_hidden'); assert.equal(done.interaction, undefined);
    assert.ok(!JSON.stringify(p.runs.events(alice.id, run.id)).includes('synthetic-approval-secret'));
  } finally { await p.close(); }
});

test('human answers use login/CSRF, reject logged-out sessions, and keep answer text out of audit secrets', async () => {
  const { p, app, alice, token, call, responses, start } = await fixture('question');
  try {
    const run = await start(); assert.ok(run.interaction);
    const body = { requestId: run.interaction.requestId, response: 'synthetic-approval-secret' };
    const cookieAnswer = (headers: Record<string, string>) => app.request(`/v1/runs/${run.id}/answer`, {
      method: 'POST', headers: { cookie: `ganyx_session=${token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    assert.equal((await cookieAnswer({ origin: 'http://localhost' })).status, 403);
    assert.equal((await cookieAnswer({ origin: 'https://evil.example', 'x-csrf-token': p.auth.csrf(token) })).status, 403);
    p.identity.revokeSession(token);
    assert.equal((await call(run.id, body)).status, 401);
    assert.deepEqual(responses, []);
    const fresh = p.identity.createSession(alice.id).token;
    assert.equal((await call(run.id, body, fresh)).status, 200);
    assert.equal((await p.runs.wait(alice.id, run.id)).status, 'succeeded');
    assert.deepEqual(responses, ['synthetic-approval-secret']);
    assert.ok(!JSON.stringify(p.runs.events(alice.id, run.id)).includes('synthetic-approval-secret'));
  } finally { await p.close(); }
});

test('cancellation immediately removes the approval at the event byte limit while retaining ownership through slow cleanup', async () => {
  const { p, alice, instance } = await fixture();
  let release!: () => void;
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  let aborted!: () => void;
  const seenAbort = new Promise<void>(resolve => { aborted = resolve; });
  p.runs.executor.execute = async (request, emit) => {
    request.setInteraction?.({ kind: 'approval', prompt: 'Allow?', async answer() { assert.fail('cancelled request cannot answer'); } });
    const used = p.db.prepare('SELECT sum(length(CAST(data AS BLOB))) AS bytes FROM run_events WHERE run_id = ?').get(request.runId) as { bytes: number };
    const event = { type: 'progress', message: '' };
    event.message = 'x'.repeat(4_000_000 - used.bytes - Buffer.byteLength(JSON.stringify(event)));
    emit(event);
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => { aborted(); resolve(); }, { once: true }));
    await cleanup; throw request.signal.reason;
  };
  try {
    const run = p.runs.create(alice.id, { instanceId: instance.id, input: 'write', approvalMode: 'interactive' });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(p.runs.get(alice.id, run.id).interaction);
    const cancelling = p.runs.cancel(alice.id, run.id);
    await seenAbort;
    assert.equal(p.runs.get(alice.id, run.id).interaction, undefined, 'cancelled approval is invalid even while cleanup is pending');
    assert.equal(p.runs.events(alice.id, run.id).at(-1)?.type, 'interaction_closed');
    assert.equal(p.runs.get(alice.id, run.id).status, 'running');
    assert.throws(() => p.runs.create(alice.id, { instanceId: instance.id, input: 'parallel' }), { code: 'concurrency_exceeded' });
    release(); await cancelling;
  } finally { release(); await p.close(); }
});

test('cancelled, expired, revoked and reconfigured requests cannot be approved later', async () => {
  for (const action of ['cancel', 'expire', 'credential', 'instance'] as const) {
    const { p, alice, connection, instance, responses, call, start } = await fixture();
    try {
      const run = await start(action === 'expire' ? 100 : 5000);
      assert.ok(run.interaction);
      if (action === 'cancel') await p.runs.cancel(alice.id, run.id);
      if (action === 'expire') { await delay(120); await p.runs.wait(alice.id, run.id); }
      if (action === 'credential') p.connections.update(alice.id, connection.id, { apiKey: 'rotated-key' });
      if (action === 'instance') {
        p.agents.publish(alice.id, p.instances.get(alice.id, instance.id).agentId, 'private');
        p.instances.update(alice.id, instance.id, { revision: 2 });
      }
      const response = await call(run.id, { requestId: run.interaction.requestId, response: 'yes' });
      assert.equal(response.status, 409, action);
      assert.deepEqual(responses, [], action);
      assert.equal(p.runs.get(alice.id, run.id).interaction, undefined, action);
    } finally { await p.close(); }
  }
});

test('real Cortx approval gates an actual HTTP write; denial, cancellation and default deny never perform it', async () => {
  let writes = 0;
  const server = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.url === '/api/update') {
      writes++;
      assert.equal(req.method, 'POST');
      assert.deepEqual(JSON.parse(raw), { value: 'go' });
      res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); return;
    }
    assert.equal(req.url, '/v1/chat/completions');
    const body = JSON.parse(raw);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
    if (body.messages.some((message: { role: string }) => message.role === 'tool')) {
      frame({ id: 'reply', model: 'fixture', choices: [{ delta: { content: 'finished' }, finish_reason: null }] });
      frame({ id: 'reply', model: 'fixture', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    } else {
      frame({ id: 'reply', model: 'fixture', choices: [{ delta: { tool_calls: [{ index: 0, id: 'write-call', type: 'function', function: { name: 'update_status', arguments: '{"value":"go"}' } }] }, finish_reason: null }] });
      frame({ id: 'reply', model: 'fixture', choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    }
    res.end('data: [DONE]\n\n');
  })().catch(error => res.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-approval-runtime-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3),
    workspaceRoot: root, network: { allowedPrivateOrigins: [origin] } });
  try {
    const user = await p.identity.createUser('native-approval', 'approval-test-password');
    const resource = await p.resources.create(user.id, { name: 'write', spec: { kind: 'http', name: 'update_status', description: 'Write status', baseURL: origin + '/api', path: 'update',
      method: 'POST', credentialRequired: false, sideEffects: 'write', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } } });
    await p.resources.publish(user.id, resource.id, 'private');
    const agent = p.agents.create(user.id, { name: 'writer', description: '', definition: { instructions: 'Use update_status.', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(user.id, agent.id, 'private');
    const connection = p.connections.create(user.id, { name: 'fixture', protocol: 'openai-chat', baseURL: origin + '/v1', model: 'fixture', apiKey: 'synthetic-native-key', capabilities: ['tools'] });
    const instance = p.instances.create(user.id, { agentId: agent.id, connectionId: connection.id, name: 'default' });
    for (const response of ['yes', 'no', 'cancel', 'deny'] as const) {
      const run = p.runs.create(user.id, { instanceId: instance.id, input: 'write', approvalMode: response === 'deny' ? 'deny' : 'interactive', timeoutMs: 5000 });
      if (response !== 'deny') {
        let pending;
        for (let attempt = 0; attempt < 200; attempt++) {
          pending = p.runs.get(user.id, run.id).interaction;
          if (pending || p.runs.get(user.id, run.id).status !== 'running' && attempt > 1) break;
          await delay(10);
        }
        assert.equal(pending?.kind, 'approval', JSON.stringify(p.runs.events(user.id, run.id)));
        assert.equal(pending.context?.toolName, 'update_status');
        assert.equal(writes, response === 'yes' ? 0 : 1, 'no HTTP write before native approval');
        if (response === 'cancel') await p.runs.cancel(user.id, run.id);
        else await p.runs.answerInteraction(user.id, run.id, { requestId: pending.requestId, response });
      }
      const done = await p.runs.wait(user.id, run.id, 5000);
      assert.equal(done.status, response === 'cancel' ? 'cancelled' : 'succeeded', JSON.stringify(done));
      assert.equal(done.interaction, undefined);
      assert.equal(writes, 1, response);
    }
  } finally {
    await p.close(); server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('an application approval is the same actionable request in both inboxes, owner only', async () => {
  const { p, app, alice, agent, instance, token, other, responses, call } = await fixture();
  const get = (url: string, key = token) => app.request(url, { headers: { authorization: 'Bearer ' + key } });
  try {
    const creation = await app.request('/v1/applications', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ops', instanceIds: [instance.id] }),
    });
    assert.equal(creation.status, 201);
    const { id } = await creation.json();
    const key = p.tokens.create(alice.id, {
      name: 'robot',
      agentIds: [agent.id],
      scopes: ['runs:write', 'runs:read'],
      applicationId: id,
    });
    const started = await p.invocations.invoke(p.auth.resolve(key.token, 'bearer'), {
      instanceId: instance.id,
      input: 'write',
      approvalMode: 'interactive',
    });
    await delay(10);
    const run = p.runs.get(alice.id, started.id);
    assert.ok(run.interaction);
    // A late request on an older conversation must outrank every more recent personal session.
    const archive = await app.request('/v1/sessions/' + run.sessionId, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(archive.status, 409);
    const inbox = async (query: string, as = token) =>
      (await (await get('/v1/activity?limit=1&' + query, as)).json()).items;
    for (let k = 0; k < 24; k++) {
      const sid = 'newer-' + k,
        created = Date.now() + k;
      p.db
        .prepare('INSERT INTO sessions(id,owner_id,instance_id,created_at) VALUES(?,?,?,?)')
        .run(sid, alice.id, instance.id, created);
      p.db
        .prepare(
          `INSERT INTO runs(id,owner_id,instance_id,session_id,agent_id,connection_id,credential_revision,snapshot,status,request_hash,budget_day,reserved_tokens,created_at)
        SELECT ?,owner_id,instance_id,?,agent_id,connection_id,credential_revision,?,'succeeded',request_hash,budget_day,0,? FROM runs WHERE id=?`,
        )
        .run(
          sid,
          sid,
          JSON.stringify({
            ...run,
            id: sid,
            sessionId: sid,
            source: 'personal',
            applicationId: undefined,
            interaction: undefined,
            createdAt: created,
            status: 'succeeded',
          }),
          created,
          run.id,
        );
    }
    assert.equal((await inbox('view=personal'))[0].runId, run.id);
    assert.equal((await inbox('applicationId=' + id + '&state=pending'))[0].runId, run.id);
    assert.deepEqual(await inbox('view=personal', other), []);
    const body = { requestId: run.interaction.requestId, response: 'yes' };
    assert.equal((await call(run.id, body, key.token)).status, 403);
    assert.equal((await call(run.id, body, other)).status, 404);
    assert.deepEqual(
      (await Promise.all([call(run.id, body), call(run.id, body)])).map((r) => r.status).sort(),
      [200, 409],
    );
    await p.runs.wait(alice.id, run.id);
    assert.deepEqual(await inbox('view=personal&state=pending'), []);
    assert.deepEqual(responses, ['yes']);
    assert.equal((await inbox('applicationId=' + id))[0].status, 'succeeded');
    const audit = p.runs.events(alice.id, run.id).filter((event) => event.type === 'interaction_answer_submitted');
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0]?.data, { requestId: run.interaction.requestId, actorId: alice.id, response: 'yes' });
    const next = await p.invocations.invoke(p.auth.resolve(key.token, 'bearer'), {
      instanceId: instance.id,
      input: 'another write',
      approvalMode: 'interactive',
    });
    await delay(10);
    const request = p.runs.get(alice.id, next.id).interaction!;
    p.db.prepare('UPDATE api_tokens SET expires_at=? WHERE id=?').run(Date.now() - 1, key.item.id);
    assert.equal((await call(next.id, { requestId: request.requestId, response: 'yes' })).status, 409);
    await p.runs.cancel(alice.id, next.id);
    assert.deepEqual(responses, ['yes'], 'an expired app token cannot release an outstanding request');
  } finally {
    await p.close();
  }
});

test('the human approval preview and answer stay out of delegated API views and replay', async () => {
  const { p, app, alice, agent, call, start } = await fixture();
  try {
    const original = p.runs.executor.execute;
    p.runs.executor.execute = (request, emit) => {
      for (const type of ['user_request', 'user_answer', 'user_question', 'interaction_result', 'tool_use'])
        emit({ type, detail: 'native-private-detail' });
      return original(request, emit);
    };
    const run = await start();
    const bot = p.tokens.create(alice.id, { name: 'reader', agentIds: [agent.id], scopes: ['runs:read'], expiresInDays: 1 });
    const read = async (path: string) => {
      const response = await app.request(path, { headers: { authorization: 'Bearer ' + bot.token } });
      assert.equal(response.status, 200);
      return response.text();
    };
    assert.ok(run.interaction?.context?.inputPreview);
    const path = '/v1/runs/' + run.id;
    assert.equal(JSON.parse(await read(path)).interaction, undefined);
    assert.equal(JSON.parse(await read('/v1/runs')).items[0].interaction, undefined);
    assert.equal((await call(run.id, { requestId: run.interaction.requestId, response: 'yes' })).status, 200);
    await p.runs.wait(alice.id, run.id);
    const stream = await read(path + '/events');
    assert.match(stream, /interaction_requested/);
    assert.doesNotMatch(stream, /inputPreview|"response":"yes"|Allow write|native-private-detail/);
    assert.match(JSON.stringify(p.runs.events(alice.id, run.id)), /inputPreview/);
  } finally { await p.close(); }
});
