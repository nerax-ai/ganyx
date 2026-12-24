import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPlatform } from './platform';
import type { Connection } from '@ganyx/contracts';

const frame = (res: ServerResponse, data: unknown, event?: string) => res.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
const eventually = async (check: () => boolean) => {
  for (let attempt = 0; attempt < 300; attempt++) { if (check()) return; await delay(10); }
  assert.fail('observable event did not arrive within 3s');
};

test('real Cortx/Synax providers stream over pinned HTTP for all three protocols and preserve caller-owned history', async () => {
  for (const protocol of ['openai-chat', 'openai-responses', 'anthropic'] as const) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const requests: { path: string; authorization?: string; key?: string; body: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => { void (async () => {
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push({ path: req.url!, authorization: req.headers.authorization, key: req.headers['x-api-key'] as string | undefined, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (protocol === 'openai-chat') {
        frame(res, { id: 'reply', model: 'fixture-chat', choices: [{ delta: { content: 'first' }, finish_reason: null }] });
        await gate;
        frame(res, { id: 'reply', model: 'fixture-chat', choices: [{ delta: { content: '-last' }, finish_reason: null }] });
        frame(res, { id: 'reply', model: 'fixture-chat', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
        res.end('data: [DONE]\n\n');
      } else if (protocol === 'openai-responses') {
        frame(res, { id: 'reply', model: 'fixture-responses' }, 'response.created');
        frame(res, { item: { id: 'text', type: 'message' } }, 'response.output_item.added');
        frame(res, { item_id: 'text', delta: 'first' }, 'response.output_text.delta');
        await gate;
        frame(res, { item_id: 'text', delta: '-last' }, 'response.output_text.delta');
        frame(res, { item: { id: 'text', type: 'message' } }, 'response.output_item.done');
        frame(res, { response: { stop_reason: 'stop', usage: { input_tokens: 10, output_tokens: 5 } } }, 'response.completed');
        res.end();
      } else {
        frame(res, { type: 'message_start', message: { id: 'reply', model: 'fixture-anthropic', usage: { input_tokens: 10 } } }, 'message_start');
        frame(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start');
        frame(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'first' } }, 'content_block_delta');
        await gate;
        frame(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '-last' } }, 'content_block_delta');
        frame(res, { type: 'content_block_stop', index: 0 }, 'content_block_stop');
        frame(res, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }, 'message_delta');
        frame(res, { type: 'message_stop' }, 'message_stop');
        res.end();
      }
    })().catch(error => { res.destroy(error); }); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const root = await mkdtemp(join(tmpdir(), 'ganyx-real-runtime-'));
    const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), workspaceRoot: root,
      network: { allowedPrivateOrigins: [origin] } });
    try {
      const user = await p.identity.createUser('runner', 'runtime-test-password');
      const agent = p.agents.create(user.id, { name: 'real', description: '', definition: { instructions: 'Answer the input.', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
      p.agents.publish(user.id, agent.id, 'private');
      const connection: Connection = p.connections.create(user.id, { name: 'fixture', protocol, baseURL: origin + (protocol === 'anthropic' ? '' : '/v1'), model: 'selected-model', apiKey: 'synthetic-protocol-key', capabilities: [] });
      const instance = p.instances.create(user.id, { agentId: agent.id, connectionId: connection.id, name: 'default', isDefault: true });
      const run = p.runs.create(user.id, { instanceId: instance.id, input: 'hello' });
      await eventually(() => p.runs.events(user.id, run.id).some(event => event.type === 'text_delta'));
      assert.equal(p.runs.get(user.id, run.id).status, 'running', 'first increment must precede completion');
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.body.model, 'selected-model');
      assert.equal(requests[0]!.body.stream, true);
      assert.equal(protocol === 'anthropic' ? requests[0]!.key : requests[0]!.authorization, protocol === 'anthropic' ? 'synthetic-protocol-key' : 'Bearer synthetic-protocol-key');
      assert.equal(requests[0]!.path, protocol === 'anthropic' ? '/v1/messages' : protocol === 'openai-chat' ? '/v1/chat/completions' : '/v1/responses');
      release();
      const done = await p.runs.wait(user.id, run.id, 5000);
      assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
      assert.equal(done.text, 'first-last');
      assert.deepEqual(done.usage, { inputTokens: 10, outputTokens: 5, estimated: false });
      const second = p.runs.create(user.id, { instanceId: instance.id, sessionId: run.sessionId, input: 'again' });
      assert.equal((await p.runs.wait(user.id, second.id, 5000)).status, 'succeeded');
      assert.ok(JSON.stringify(requests[1]!.body).includes('first-last'), 'second turn must restore the original session history');
      assert.ok(!JSON.stringify(p.runs.events(user.id, run.id)).includes('synthetic-protocol-key'));
    } finally {
      release();
      await p.close();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('real provider usage cannot silently exceed the Run budget and absent usage remains conservatively charged', async () => {
  let mode: 'over' | 'absent' = 'over';
  const requests: { max_tokens: number }[] = [];
  const server = createServer((req, res) => { void (async () => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    frame(res, { id: 'reply', model: 'fixture', choices: [{ delta: { content: 'done' }, finish_reason: null }] });
    frame(res, { id: 'reply', model: 'fixture', choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: mode === 'over' ? { prompt_tokens: 300, completion_tokens: 1 } : { prompt_tokens: 0, completion_tokens: 0 } });
    res.end('data: [DONE]\n\n');
  })().catch(error => res.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-model-budget-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3),
    workspaceRoot: root, network: { allowedPrivateOrigins: [origin] } });
  try {
    const user = await p.identity.createUser('budget-runner', 'runtime-test-password');
    const agent = p.agents.create(user.id, { name: 'budget', description: '', definition: { instructions: 'Answer.', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    p.agents.publish(user.id, agent.id, 'private');
    const connection = p.connections.create(user.id, { name: 'fixture', protocol: 'openai-chat', baseURL: origin + '/v1', model: 'fixture', apiKey: 'synthetic-budget-key', capabilities: [] });
    const instance = p.instances.create(user.id, { agentId: agent.id, connectionId: connection.id, name: 'default' });
    const over = p.runs.create(user.id, { instanceId: instance.id, input: 'hello', maxTotalTokens: 256 });
    const failed = await p.runs.wait(user.id, over.id, 5000);
    assert.equal(failed.status, 'failed'); assert.equal(failed.error?.code, 'budget_exceeded');
    mode = 'absent';
    const missing = p.runs.create(user.id, { instanceId: instance.id, input: 'hello', maxTotalTokens: 256 });
    const done = await p.runs.wait(user.id, missing.id, 5000);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
    assert.equal(done.usage?.estimated, true);
    assert.equal(done.usage!.inputTokens + done.usage!.outputTokens, 256);
    assert.equal(done.usage!.outputTokens, requests.at(-1)!.max_tokens);
  } finally {
    await p.close(); server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('packed Chat: split accounting, continuation, malformed frames, attempt isolation and no partial replay', async () => {
  const usage = { prompt_tokens: 10, completion_tokens: 5 };
  const requests: { stream_options: unknown }[] = [];
  let scenario = '';
  const server = createServer((req, res) => { void (async () => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const first = requests.length === 1;
    if (scenario === 'disconnect' && first) { res.destroy(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (choices: unknown[], accounting = false) => frame(res, { id: 'test', model: 'fixture', choices, ...(accounting ? { usage } : {}) });
    send([{ delta: { content: scenario === 'continue' && !first ? 'second' : 'first' }, finish_reason: null }]);
    if (scenario === 'partial' && first) { await delay(60); res.destroy(); return; }
    if (scenario === 'broken') res.write('data: {broken\n\n');
    if (scenario !== 'eof') send([{ delta: {}, finish_reason: scenario === 'filter' ? 'content_filter' : scenario === 'truncated' || (scenario === 'continue' && first) ? 'length' : 'stop' }], scenario !== 'split');
    if (scenario === 'split') send([], true);
    res.end('data: [DONE]\n\n');
  })().catch(error => res.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-stream-proof-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3),
    workspaceRoot: root, network: { allowedPrivateOrigins: [origin] } });
  try {
    const { id: owner } = await p.identity.createUser('stream-integrity', 'runtime-test-password');
    const agent = p.agents.create(owner, { name: 'stream', description: '', definition: { instructions: 'Answer.', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    p.agents.publish(owner, agent.id, 'private');
    const connection = p.connections.create(owner, { name: 'fixture', protocol: 'openai-chat', baseURL: `${origin}/v1`, model: 'fixture', apiKey: 'synthetic-protocol-key', capabilities: [] });
    const { id: instanceId } = p.instances.create(owner, { agentId: agent.id, connectionId: connection.id, name: 'default', isDefault: true });
    for (scenario of ['together', 'split', 'eof', 'broken', 'filter', 'continue', 'disconnect', 'partial', 'truncated']) {
      requests.length = 0;
      const run = p.runs.create(owner, { instanceId, input: 'hello' });
      const done = await p.runs.wait(owner, run.id, 5_000);
      const events = p.runs.events(owner, run.id);
      const deltas = events.filter(e => e.type === 'text_delta').map(e => (e.data as { delta: string }).delta).join('');
      if (scenario === 'truncated') {
        assert.equal(done.status, 'failed');
        assert.equal(done.error?.code, 'model_output_truncated');
        assert.equal(done.text, undefined);
        continue;
      }
      assert.equal(requests.length, ['continue', 'disconnect'].includes(scenario) ? 2 : 1, scenario);
      assert.deepEqual(requests[0]!.stream_options, { include_usage: true });
      assert.equal(deltas, scenario === 'continue' ? 'firstsecond' : 'first', scenario);
      const failed = ['eof', 'broken', 'filter', 'partial'].includes(scenario);
      assert.equal(done.status, failed ? 'failed' : 'succeeded', scenario);
      assert.equal(events.filter(e => ['failed', 'succeeded'].includes(e.type)).length, 1);
      if (failed) { assert.equal(done.text, undefined); continue; }
      assert.equal(done.text, deltas, scenario);
      if (scenario === 'disconnect') assert.equal(done.usage?.estimated, true);
      else {
        const n = scenario === 'continue' ? 2 : 1;
        assert.deepEqual(done.usage, { inputTokens: n * 10, outputTokens: n * 5, estimated: false });
        assert.equal(events.filter(e => e.type === 'model_usage').length, n);
      }
    }
  } finally {
    await p.close(); server.closeAllConnections(); server.close();
    await rm(root, { recursive: true, force: true });
  }
});
