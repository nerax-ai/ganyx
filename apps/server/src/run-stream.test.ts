import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { createPlatform } from './platform';

const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, marker: string) => {
  const decoder = new TextDecoder();
  let value = '';
  while (!value.includes(marker)) {
    const chunk = await reader.read();
    if (chunk.done) assert.fail(`stream ended without ${marker}: ${value}`);
    value += decoder.decode(chunk.value, { stream: true });
  }
  return value;
};

test('real HTTP/SSE: two users with two instances stream independently; cancellation, publication and credential routing do not cross', { timeout: 15_000 }, async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: { key: string; model: string; messages: unknown }[] = [];
  const model = createServer((req, res) => { void (async () => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    calls.push({ key: req.headers.authorization!, model: body.model, messages: body.messages });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (content: string | undefined, finish: boolean) => res.write(`data: ${JSON.stringify({ id: 'reply', model: body.model, choices: [{ delta: content ? { content } : {}, finish_reason: finish ? 'stop' : null }], ...(finish ? { usage: { prompt_tokens: 5, completion_tokens: 2 } } : {}) })}\n\n`);
    send(`first:${body.model}`, false);
    await gate;
    if (!res.destroyed) { send(':last', false); send(undefined, true); res.end('data: [DONE]\n\n'); }
  })().catch(error => res.destroy(error)); });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const modelAddress = model.address();
  assert.ok(modelAddress && typeof modelAddress !== 'string');
  const modelOrigin = `http://127.0.0.1:${modelAddress.port}`;
  const root = await mkdtemp(join(tmpdir(), 'ganyx-api-stream-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), workspaceRoot: root, network: { allowedPrivateOrigins: [modelOrigin] } });
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: createApp(p).fetch });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  const call = (path: string, token: string, body?: unknown) => fetch(origin + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
  try {
    const users = await Promise.all(['alice', 'bob'].map(name => p.identity.createUser(name, 'stream-test-password')));
    const agent = p.agents.create(users[0]!.id, { name: 'shared', description: '', definition: { instructions: 'answer', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    p.agents.publish(users[0]!.id, agent.id, 'public');
    const cases = users.flatMap(user => ['one', 'two'].map(name => {
      const connection = p.connections.create(user.id, { name, protocol: 'openai-chat', baseURL: `${modelOrigin}/v1`, model: `${user.username}-${name}`, apiKey: `synthetic-${user.username}-${name}`, capabilities: [] });
      const instance = p.instances.create(user.id, { agentId: agent.id, connectionId: connection.id, name, isDefault: name === 'one' });
      return { user, token: p.identity.createSession(user.id).token, instance, connection };
    }));
    const runs = await Promise.all(cases.map(async item => {
      const response = await call('/v1/runs', item.token, { instanceId: item.instance.id, input: `private-input:${item.user.username}` });
      assert.equal(response.status, 202);
      return response.json();
    }));
    for (let index = 0; index < cases.length; index++) {
      const response = await call(`/v1/runs/${runs[index].id}/events`, cases[index]!.token);
      assert.equal(response.status, 200);
      const reader = response.body!.getReader(); readers.push(reader);
      const first = await readUntil(reader, 'event: text_delta\n');
      assert.ok(first.includes(cases[index]!.connection.model));
      assert.equal(p.runs.get(cases[index]!.user.id, runs[index].id).status, 'running');
    }
    assert.equal(calls.length, 4);
    for (const item of cases) {
      const bound = calls.find(value => value.model === item.connection.model)!;
      assert.equal(bound.key, `Bearer synthetic-${item.connection.model}`);
      assert.ok(JSON.stringify(bound.messages).includes(`private-input:${item.user.username}`));
      const otherUser = item.user.username === 'alice' ? 'bob' : 'alice';
      assert.ok(!JSON.stringify(bound.messages).includes(`private-input:${otherUser}`));
    }
    assert.equal((await call(`/v1/runs/${runs[0].id}/events`, cases[2]!.token)).status, 404);
    const cancel = await call(`/v1/runs/${runs[0].id}/cancel`, cases[0]!.token, {});
    assert.equal((await cancel.json()).status, 'cancelled');
    p.agents.update(users[0]!.id, agent.id, { definition: { instructions: 'new instructions', inputSchema: { type: 'string' }, resources: [], capabilities: [] } });
    p.agents.publish(users[0]!.id, agent.id, 'public');
    for (let i = 1; i < runs.length; i++) assert.equal(p.runs.get(cases[i]!.user.id, runs[i].id).status, 'running');
    release();
    await readUntil(readers[0]!, 'event: cancelled\n');
    for (let i = 1; i < runs.length; i++) {
      await readUntil(readers[i]!, 'event: succeeded\n');
      const result = await (await call(`/v1/runs/${runs[i].id}`, cases[i]!.token)).json();
      assert.equal(result.revision, 1, 'publishing v2 must not alter an active v1 Run');
      assert.equal(result.text, `first:${cases[i]!.connection.model}:last`);
    }
  } finally {
    release();
    await Promise.all(readers.map(reader => reader.cancel().catch(() => {})));
    await p.close();
    if ('closeAllConnections' in server) server.closeAllConnections();
    model.closeAllConnections();
    await Promise.all([server, model].map(target => new Promise<void>((resolve, reject) => target.close(error => error ? reject(error) : resolve()))));
    await rm(root, { recursive: true, force: true });
  }
});

test('live SSE stops on auth revocation and a disconnected subscriber does not cancel the Run', { timeout: 10_000 }, async () => {
  let release!: () => void;
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), executor: { execute(_request, emit) {
    emit({ type: 'text_delta', delta: 'first' });
    return new Promise(resolve => { release = () => resolve({ text: 'done', messages: [] }); });
  } } });
  const app = createApp(p);
  try {
    const user = await p.identity.createUser('subscriber', 'subscriber-test-password');
    const token = p.identity.createSession(user.id).token;
    const agent = p.agents.create(user.id, { name: 'stream', description: '', definition: { instructions: 'answer', inputSchema: { type: 'string' }, resources: [], capabilities: [] } });
    p.agents.publish(user.id, agent.id, 'private');
    const connection = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', baseURL: 'https://example.com/v1', model: 'model', apiKey: 'synthetic-stream-key', capabilities: [] });
    const instance = p.instances.create(user.id, { agentId: agent.id, connectionId: connection.id, name: 'default' });
    const run = p.runs.create(user.id, { instanceId: instance.id, input: 'hello' });
    const request = () => app.request(`/v1/runs/${run.id}/events`, { headers: { authorization: `Bearer ${token}` } });
    const disconnected = (await request()).body!.getReader();
    await readUntil(disconnected, 'event: text_delta\n');
    await disconnected.cancel();
    assert.equal(p.runs.get(user.id, run.id).status, 'running');
    const revoked = (await request()).body!.getReader();
    await readUntil(revoked, 'event: text_delta\n');
    p.identity.revokeSession(token);
    const end = await readUntil(revoked, 'event: subscription_error\n');
    assert.ok(end.includes('unauthenticated'));
    assert.equal((await revoked.read()).done, true);
    assert.equal(p.runs.get(user.id, run.id).status, 'running');
    release();
    assert.equal((await p.runs.wait(user.id, run.id)).status, 'succeeded');
  } finally { release?.(); await p.close(); }
});
