import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from './app';
import { createPlatform } from './platform';
import type { RunExecutor } from './execution';

async function setup(executor: RunExecutor) {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), executor });
  const app = createApp(p);
  const alice = await p.identity.createUser('api-alice', 'api-test-password-123');
  const bob = await p.identity.createUser('api-bob', 'api-test-password-123');
  const token = p.identity.createSession(alice.id).token;
  const other = p.identity.createSession(bob.id).token;
  const agent = p.agents.create(alice.id, { name: 'api', description: '', definition: { instructions: 'Answer.', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
  p.agents.publish(alice.id, agent.id, 'private');
  const connection = p.connections.create(alice.id, { name: 'fixture', protocol: 'openai-chat', baseURL: 'https://example.com/v1', model: 'fixture', apiKey: 'synthetic-api-key', capabilities: [] });
  const instance = p.instances.create(alice.id, { agentId: agent.id, connectionId: connection.id, name: 'default', isDefault: true });
  const call = (path: string, options: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) => app.request(path, {
    method: options.method ?? 'GET', headers: { authorization: `Bearer ${options.token ?? token}`, 'content-type': 'application/json', ...options.headers },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return { p, app, alice, bob, token, other, agent, instance, call };
}

test('Run HTTP exposes one sync/async execution, authenticated event replay and caller-owned sessions', async () => {
  const { p, alice, other, agent, call } = await setup({ async execute(_request, emit) {
    for (let i = 0; i < 130; i++) emit({ type: 'progress', index: i });
    emit({ type: 'text_delta', delta: 'answer' });
    emit({ type: 'tool_use', toolCall: { id: 'inspect-1', name: 'inspect', input: { query: 'pods' } } });
    return { text: 'answer', messages: [], usage: { inputTokens: 3, outputTokens: 2 } };
  } });
  try {
    const response = await call('/v1/runs', { method: 'POST', body: { agent: agent.name, input: 'hello', waitMs: 5000 }, headers: { 'idempotency-key': 'api-first' } });
    assert.equal(response.status, 200);
    const run = await response.json();
    assert.equal(run.status, 'succeeded');
    assert.equal((await call(`/v1/runs/${run.id}`)).status, 200);
    assert.equal((await call(`/v1/runs/${run.id}`, { token: other })).status, 404);
    assert.equal((await call(`/v1/runs/${run.id}/events`, { token: other })).status, 404);
    const events = await call(`/v1/runs/${run.id}/events`, { headers: { 'last-event-id': '1' } });
    assert.equal(events.headers.get('content-type')?.split(';')[0], 'text/event-stream');
    const text = await events.text();
    assert.ok(!text.includes('id: 1\n'));
    assert.ok(text.includes('event: tool_use\n'));
    assert.ok(text.includes('"query":"pods"'));
    assert.ok(text.includes('event: succeeded\n'));
    assert.equal((text.match(/event: progress\n/g) ?? []).length, 130, 'replay drains every bounded event batch');
    assert.equal((await call(`/v1/runs/${run.id}/events?after=4000`)).status, 400);
    assert.equal((await call(`/v1/sessions/${run.sessionId}`)).status, 200);
    assert.equal((await call(`/v1/sessions/${run.sessionId}`, { token: other })).status, 404);
    const sessions = await (await call('/v1/sessions')).json();
    assert.equal(sessions.items.length, 1);
    assert.equal(sessions.items[0].id, run.sessionId);
    assert.equal((await call(`/v1/sessions/${run.sessionId}`, { method: 'DELETE' })).status, 204);
    assert.equal(p.runs.page(alice.id).items.length, 0);
  } finally { await p.close(); }
});

test('revocable application tokens are restricted to their named Agents and run scopes', async () => {
  const { p, agent, instance, call } = await setup({ async execute() { return { text: 'answer', messages: [] }; } });
  try {
    const created = await call('/v1/tokens', { method: 'POST', body: { name: 'company-app', agentIds: [agent.id], scopes: ['runs:read', 'runs:write'], expiresInDays: 30 } });
    assert.equal(created.status, 201);
    const { token, item } = await created.json();
    const listing = await (await call('/v1/tokens')).json();
    assert.ok(!JSON.stringify(listing).includes(token));
    const response = await call('/v1/runs', { method: 'POST', token, body: { instanceId: instance.id, input: 'from another project', waitMs: 5000 } });
    assert.equal(response.status, 200);
    assert.equal((await call('/v1/connections', { token })).status, 403);
    assert.equal((await call('/v1/tokens', { token })).status, 403);
    assert.equal((await call('/v1/agents', { token })).status, 403);
    assert.equal((await call(`/v1/tokens/${item.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await call('/v1/runs', { method: 'POST', token, body: { agent: agent.id, input: 'revoked' } })).status, 401);
  } finally { await p.close(); }
});

test('application sessions isolate instance, identity, API keys and history including retries', async () => {
  const { p, instance, agent, alice, other, call } = await setup({
    async execute() {
      return { text: 'ok', messages: [] };
    },
  });
  try {
    const create = async (name: string) => {
      const response = await call('/v1/applications', { method: 'POST', body: { name, instanceIds: [instance.id] } });
      assert.equal(response.status, 201);
      return (await response.json()).id;
    };
    const issue = async (applicationId?: string) => {
      const response = await call('/v1/tokens', {
        method: 'POST',
        body: { name: 'service', applicationId, agentIds: [agent.id], scopes: ['runs:read', 'runs:write'] },
      });
      assert.equal(response.status, 201);
      return response.json();
    };
    const a = await create('review'),
      b = await create('ops');
    const first = await issue(a),
      second = await issue(b),
      legacy = await issue();
    const headers = { 'x-ganyx-user': 'alice' };
    const start = (token: string, fields: object = {}, key?: string) =>
      call('/v1/runs', {
        token,
        method: 'POST',
        body: {
          instanceId: instance.id,
          input: 'hello',
          waitMs: 5000,
          externalUserId: 'alice',
          externalSessionId: 'thread',
          ...fields,
        },
        headers: key ? { 'idempotency-key': key } : {},
      });
    const one = await (await start(first.token, {}, 'same')).json();
    assert.equal(one.applicationId, a);
    assert.ok(one.sessionId);
    const two = await (await start(second.token, {}, 'same')).json();
    assert.ok(two.sessionId && two.sessionId !== one.sessionId);
    const bob = await (await start(first.token, { externalUserId: 'bob' })).json();
    assert.ok(bob.sessionId && bob.sessionId !== one.sessionId);
    assert.notEqual(
      (await (await start(first.token, { externalSessionId: 'another' })).json()).sessionId,
      one.sessionId,
    );
    assert.equal((await start(first.token, { sessionId: bob.sessionId, externalSessionId: undefined })).status, 404);
    assert.equal((await start(second.token, { sessionId: one.sessionId, externalSessionId: undefined })).status, 404);
    assert.equal(
      (
        await call('/v1/runs', {
          method: 'POST',
          body: { instanceId: instance.id, sessionId: one.sessionId, input: 'impersonation' },
        })
      ).status,
      404,
    );
    const extra = p.instances.create(alice.id, {
      name: 'excluded',
      agentId: agent.id,
      connectionId: instance.connectionId,
    });
    assert.equal((await start(first.token, { instanceId: extra.id })).status, 404);
    for (const token of [second.token, legacy.token, other]) {
      for (const path of [
        `/v1/sessions/${one.sessionId}`,
        ...['', '/artifacts', '/events'].map((s) => `/v1/runs/${one.id}${s}`),
      ])
        assert.equal((await call(path, { token, headers })).status, 404);
      assert.equal((await call(`/v1/runs/${one.id}/cancel`, { token, headers, method: 'POST' })).status, 404);
      for (const path of ['/v1/runs', '/v1/sessions'])
        assert.ok(!(await (await call(path, { token, headers })).text()).includes(one.sessionId));
    }
    assert.equal(
      (await call(`/v1/runs/${one.id}`, { token: first.token, headers: { 'x-ganyx-user': 'bob' } })).status,
      404,
    );
    assert.equal((await call(`/v1/runs/${one.id}`, { token: first.token, headers })).status, 200);
    assert.equal((await call('/v1/applications', { token: first.token })).status, 403);
    assert.equal((await call(`/v1/applications/${a}`, { token: other })).status, 404);
    const rotated = await issue(a);
    await call(`/v1/tokens/${first.item.id}`, { method: 'DELETE' });
    assert.equal((await start(first.token)).status, 401);
    assert.equal((await (await start(rotated.token, {}, 'same')).json()).id, one.id);
    assert.equal((await (await start(rotated.token)).json()).sessionId, one.sessionId);
    const internal = await (
      await start(rotated.token, { sessionId: one.sessionId, externalSessionId: undefined })
    ).json();
    assert.equal(internal.sessionId, one.sessionId);
    assert.equal(internal.externalSessionId, 'thread');
    const anonymous = await (
      await start(rotated.token, { externalUserId: undefined, externalSessionId: undefined })
    ).json();
    assert.ok(anonymous.sessionId);
    assert.equal((await call('/v1/runs/' + anonymous.id, { token: rotated.token, headers })).status, 404);
    assert.equal((await call('/v1/runs/' + one.id, { token: rotated.token })).status, 404);
    const history = await (
      await call('/v1/runs?source=application&applicationId=' + a, { token: rotated.token })
    ).json();
    assert.deepEqual(
      history.items.map((item: { id: string }) => item.id),
      [anonymous.id],
    );
    const archive = (archived: boolean) =>
      call(`/v1/sessions/${one.sessionId}`, { method: 'PATCH', body: { archived } });
    assert.equal((await archive(true)).status, 200);
    assert.equal((await start(rotated.token)).status, 409);
    const page = async (query: string) => (await (await call('/v1/activity?' + query)).json()).items;
    assert.equal((await page('view=personal')).length, 0);
    assert.equal((await page(`applicationId=${a}&archived=true`))[0].id, one.sessionId);
    assert.equal((await archive(false)).status, 200);
    assert.equal((await page(`applicationId=${a}&q=alice`)).length, 2);
    assert.equal((await page(`applicationId=${a}&q=bob`))[0].id, bob.sessionId);
    assert.equal((await call(`/v1/sessions/${one.sessionId}`, { method: 'DELETE' })).status, 204);
    assert.equal((await start(rotated.token, {}, 'same')).status, 409);
    assert.equal(
      (await call('/v1/applications/' + a, { method: 'PUT', body: { name: 'review', instanceIds: [extra.id] } })).status,
      200,
    );
    assert.equal((await start(rotated.token)).status, 401, 'changed instance grants invalidate previous tokens');
    const replacement = await issue(a);
    assert.equal(
      (await call(`/v1/runs/${bob.id}`, { token: replacement.token, headers: { 'x-ganyx-user': 'bob' } })).status,
      404,
    );
    assert.deepEqual((await (await call('/v1/sessions', { token: replacement.token, headers })).json()).items, []);
    assert.equal((await start(second.token)).status, 200, 'unrelated apps survive reconfiguration');
  } finally {
    await p.close();
  }
});

test('business code reaches owner, SSE and next turn intact; diagnostics do not echo credentials', async () => {
  const source = 'const KEY="local"; const href="?key=todo"; if(e.key==="Enter")save();';
  const { p, call, agent } = await setup({ async execute(request, emit) {
    if (request.history.length) return { text: JSON.stringify(request.history), messages: [] };
    emit({ type: 'text_delta', delta: source });
    emit({ type: 'text', content: source });
    emit({ type: 'error', message: 'password=internal-only', authorization: 'Bearer diagnostic-only' });
    return { text: source, messages: [{ role: 'assistant', content: [{ type: 'text', text: source }] }] };
  } });
  try {
    const send = async (sessionId?: string) => (await call('/v1/runs', { method: 'POST',
      body: { agent: agent.name, input: source, waitMs: 5000, sessionId } })).json();
    const run = await send();
    assert.equal(run.input, source);
    assert.equal(run.text, source);
    const replay = await (await call('/v1/runs/' + run.id + '/events')).text();
    assert.doesNotMatch(replay, /internal-only|diagnostic-only/);
    const events = replay.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
    assert.equal(events.find(event => event.type === 'text_delta').data.delta, source);
    assert.equal(events.find(event => event.type === 'text').data.content, source);
    assert.equal(JSON.parse((await send(run.sessionId)).text)[0].content[0].text, source);
  } finally { await p.close(); }
});
