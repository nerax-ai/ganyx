import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { agentDefinitionSchema } from '@ganyx/contracts';
import { createPlatform } from './platform';

type ModelRequest = { messages: { role: string; content?: unknown }[]; tools?: { function: { name: string } }[]; max_tokens: number };
const reply = (res: ServerResponse, content: string | { id: string; name: string; input: unknown }[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const delta = typeof content === 'string' ? { content } : { tool_calls: content.map((tool, index) => ({ index, id: tool.id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.input) } })) };
  res.write(`data: ${JSON.stringify({ id: 'reply', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\n`);
  res.end(`data: ${JSON.stringify({ id: 'reply', model: 'fixture', choices: [{ delta: {}, finish_reason: typeof content === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
};
const isChild = (body: ModelRequest) => JSON.stringify(body.messages.filter(message => message.role === 'system')).includes('You are a sub-agent');
const hasTool = (body: ModelRequest) => body.messages.some(message => message.role === 'tool');
const bounded = <T>(operation: Promise<T>) => Promise.race([operation, delay(5000, undefined, { ref: false }).then(() => assert.fail('fixture did not reach the expected native boundary'))]);

async function fixture(model: (body: ModelRequest, res: ServerResponse, key: string) => void | Promise<void>, subAgents = { maxCalls: 4, maxConcurrent: 2 }) {
  const definition = agentDefinitionSchema.parse({ instructions: 'ROOT_AGENT. Delegate and summarize the completed results.', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [], subAgents });
  const keys: string[] = [];
  const server = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.url === '/api/status') { keys.push(String(req.headers.authorization)); res.setHeader('content-type', 'application/json'); res.end('{"status":"healthy"}'); return; }
    assert.equal(req.url, '/v1/chat/completions');
    await model(JSON.parse(raw), res, String(req.headers.authorization));
  })().catch(error => res.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-sub-agents-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), workspaceRoot: root, network: { allowedPrivateOrigins: [origin] } });
  const alice = await p.identity.createUser('child-alice', 'sub-agent-test-password');
  const resource = await p.resources.create(alice.id, { name: 'status', spec: { kind: 'http', name: 'read_status', description: 'Read status', baseURL: origin + '/api', path: 'status', method: 'GET', credentialRequired: true, sideEffects: 'read', inputSchema: { type: 'object', properties: {}, additionalProperties: false } } });
  await p.resources.publish(alice.id, resource.id, 'public');
  definition.resources = [{ id: resource.id, revision: 1 }];
  const agent = p.agents.create(alice.id, { name: 'delegator', description: '', definition }); p.agents.publish(alice.id, agent.id, 'public');
  const bind = (user: { id: string; username: string }, capabilities: ('tools')[] = ['tools']) => {
    const connection = p.connections.create(user.id, { name: 'fixture', protocol: 'openai-chat', baseURL: origin + '/v1', model: 'fixture', apiKey: `synthetic-${user.username}-model`, capabilities });
    const tool = p.toolConnections.create(user.id, { name: 'status', origin, headers: { authorization: `Bearer synthetic-${user.username}-tool` } });
    const instance = p.instances.create(user.id, { agentId: agent.id, connectionId: connection.id, name: 'default', resourceBindings: { [resource.id]: tool.id } });
    return { instance, connection };
  };
  const close = async () => { await p.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); };
  return { p, alice, agent, resource, bind, keys, close };
}

test('sub-agent configuration is explicit and bounded, and requires a tool-capable model even without other resources', async () => {
  const base = { instructions: 'Delegate.', inputSchema: { type: 'string' }, resources: [], capabilities: [] };
  assert.equal(agentDefinitionSchema.parse(base).subAgents, undefined);
  assert.deepEqual(agentDefinitionSchema.parse({ ...base, subAgents: {} }).subAgents, { maxCalls: 4, maxConcurrent: 2 });
  for (const subAgents of [{ maxCalls: 0 }, { maxCalls: 9 }, { maxConcurrent: 5 }, { maxCalls: 1, maxConcurrent: 2 }, { fullAccess: true }])
    assert.equal(agentDefinitionSchema.safeParse({ ...base, subAgents }).success, false);
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3) });
  try {
    const user = await p.identity.createUser('child-capability', 'sub-agent-test-password');
    const agent = p.agents.create(user.id, { name: 'delegator', description: '', definition: agentDefinitionSchema.parse({ ...base, subAgents: {} }) }); p.agents.publish(user.id, agent.id, 'private');
    const connection = p.connections.create(user.id, { name: 'no-tools', protocol: 'openai-chat', baseURL: 'https://example.com/v1', model: 'fixture', apiKey: 'synthetic-key', capabilities: [] });
    assert.throws(() => p.instances.create(user.id, { agentId: agent.id, connectionId: connection.id, name: 'default' }), { code: 'incompatible_model' });
  } finally { await p.close(); }
});

test('accepted child calls are bounded for the whole Run, not reset when a foreground child completes', async () => {
  let parentCalls = 0, children = 0, denial = '';
  const f = await fixture((body, res) => {
    if (isChild(body)) { children++; reply(res, 'child done'); }
    else if (++parentCalls <= 2) reply(res, [{ id: `delegate-${parentCalls}`, name: 'agent', input: { prompt: 'Do bounded work.' } }]);
    else { denial = JSON.stringify(body.messages); reply(res, 'finished'); }
  }, { maxCalls: 1, maxConcurrent: 1 });
  try {
    const run = f.p.runs.create(f.alice.id, { instanceId: f.bind(f.alice).instance.id, input: 'work' });
    const done = await f.p.runs.wait(f.alice.id, run.id, 5000);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
    assert.equal(children, 1); assert.match(denial, /sub_agent_limit/);
    assert.equal(f.p.runs.events(f.alice.id, run.id).filter(event => event.type === 'agent_started').length, 1);
  } finally { await f.close(); }
});

test('background concurrency cannot bypass a shared limit or let the parent succeed before the child settles', async () => {
  let release!: () => void, started!: () => void, parentContinued!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), seen = new Promise<void>(resolve => { started = resolve; }), continued = new Promise<void>(resolve => { parentContinued = resolve; });
  let children = 0, denial = '';
  const f = await fixture(async (body, res) => {
    if (isChild(body)) { children++; started(); await gate; reply(res, 'child done'); }
    else if (!hasTool(body)) reply(res, [1, 2].map(id => ({ id: `delegate-${id}`, name: 'agent', input: { prompt: 'Bounded background work.', run_in_background: true } })));
    else { denial = JSON.stringify(body.messages); parentContinued(); reply(res, 'finished'); }
  }, { maxCalls: 4, maxConcurrent: 1 });
  try {
    const run = f.p.runs.create(f.alice.id, { instanceId: f.bind(f.alice).instance.id, input: 'work', maxTotalTokens: 32_000 });
    await bounded(Promise.all([seen, continued]));
    assert.equal(children, 1); assert.match(denial, /sub_agent_limit/);
    assert.equal(f.p.runs.get(f.alice.id, run.id).status, 'running');
    release(); assert.equal((await f.p.runs.wait(f.alice.id, run.id, 5000)).status, 'succeeded');
  } finally { release(); await f.close(); }
});

test('real simultaneous child model requests reserve one shared token budget', async () => {
  const pending: { body: ModelRequest; res: ServerResponse }[] = [];
  const parentLimits: number[] = [];
  let started!: () => void; const seen = new Promise<void>(resolve => { started = resolve; });
  const f = await fixture((body, res) => {
    if (isChild(body)) { pending.push({ body, res }); if (pending.length === 2) started(); }
    else if (!hasTool(body)) reply(res, [1, 2].map(id => ({ id: `delegate-${id}`, name: 'agent', input: { prompt: 'Parallel child.', run_in_background: true } })));
    else { parentLimits.push(body.max_tokens); reply(res, 'finished'); }
  });
  try {
    const run = f.p.runs.create(f.alice.id, { instanceId: f.bind(f.alice).instance.id, input: 'work', maxTotalTokens: 10_000 });
    await bounded(seen);
    assert.equal(pending[0]!.body.max_tokens, 4096);
    assert.equal(pending[1]!.body.max_tokens, 4096);
    assert.ok(pending.reduce((sum, { body }) => sum + body.max_tokens, 0) < 10_000);
    for (const { res } of pending) reply(res, 'child done');
    const done = await f.p.runs.wait(f.alice.id, run.id, 5000);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
    assert.equal(done.usage?.estimated, false);
    assert.equal(done.usage!.inputTokens + done.usage!.outputTokens, 75);
    assert.ok(parentLimits[0]! > 0 && parentLimits[0]! < 4096, 'the parent also sees child reservations, not a separate full budget');
  } finally { for (const { res } of pending) if (!res.writableEnded) res.destroy(); await f.close(); }
});

for (const mode of ['foreground', 'background', 'timeout', 'revocation'] as const) test(`native ${mode} child shares cancellation/deadline and closes its model connection before the Run settles`, async () => {
  let started!: () => void, closed!: () => void;
  const seen = new Promise<void>(resolve => { started = resolve; }), gone = new Promise<void>(resolve => { closed = resolve; });
  let childRequests = 0;
  const f = await fixture((body, res) => {
    if (isChild(body)) { childRequests++; res.on('close', closed); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': waiting\n\n'); started(); }
    else if (!hasTool(body)) reply(res, [{ id: 'delegate', name: 'agent', input: { prompt: 'Wait.', run_in_background: mode !== 'foreground' } }]);
    else reply(res, 'parent cannot finish early');
  });
  try {
    const { instance, connection } = f.bind(f.alice);
    const run = f.p.runs.create(f.alice.id, { instanceId: instance.id, input: 'wait', timeoutMs: mode === 'timeout' ? 300 : 5000 });
    await bounded(seen);
    if (mode === 'revocation') f.p.connections.update(f.alice.id, connection.id, { enabled: false });
    else if (mode !== 'timeout') await f.p.runs.cancel(f.alice.id, run.id);
    const done = await f.p.runs.wait(f.alice.id, run.id, 5000);
    await bounded(gone);
    assert.equal(done.status, mode === 'timeout' ? 'failed' : 'cancelled', JSON.stringify(done));
    if (mode === 'timeout') assert.equal(done.error?.code, 'timeout');
    assert.equal(childRequests, 1); assert.deepEqual(f.keys, []);
    assert.ok(!f.p.runs.events(f.alice.id, run.id).some(event => event.type === 'succeeded'));
  } finally { await f.close(); }
});

test('delegation does not grant child write tools blanket approval and interactive approval identifies the actual child tool', async () => {
  const f = await fixture((body, res) => {
    if (isChild(body)) reply(res, hasTool(body) ? 'child done' : [{ id: 'child-write', name: 'write_status', input: {} }]);
    else reply(res, hasTool(body) ? 'finished' : [{ id: 'delegate', name: 'agent', input: { prompt: 'Perform reviewed write.' } }]);
  });
  try {
    assert.equal(f.resource.spec.kind, 'http');
    await f.p.resources.update(f.alice.id, f.resource.id, { spec: { ...f.resource.spec, kind: 'http', name: 'write_status', method: 'POST', sideEffects: 'write' } });
    await f.p.resources.publish(f.alice.id, f.resource.id, 'public');
    f.p.agents.update(f.alice.id, f.agent.id, { definition: { ...f.agent.definition, resources: [{ id: f.resource.id, revision: 2 }] } });
    f.p.agents.publish(f.alice.id, f.agent.id, 'public');
    const { instance } = f.bind(f.alice);
    const denied = f.p.runs.create(f.alice.id, { instanceId: instance.id, input: 'write' });
    assert.equal((await f.p.runs.wait(f.alice.id, denied.id, 5000)).status, 'succeeded');
    assert.deepEqual(f.keys, [], 'default deny still blocks the actual HTTP POST');
    const run = f.p.runs.create(f.alice.id, { instanceId: instance.id, input: 'write', approvalMode: 'interactive', timeoutMs: 5000 });
    let pending;
    for (let attempt = 0; attempt < 200; attempt++) { pending = f.p.runs.get(f.alice.id, run.id).interaction; if (pending) break; await delay(5); }
    assert.equal(pending?.kind, 'approval', JSON.stringify(f.p.runs.events(f.alice.id, run.id)));
    assert.equal(pending.context?.toolName, 'write_status');
    assert.deepEqual(f.keys, []);
    await f.p.runs.answerInteraction(f.alice.id, run.id, { requestId: pending.requestId, response: 'yes' });
    assert.equal((await f.p.runs.wait(f.alice.id, run.id, 5000)).status, 'succeeded');
    assert.equal(f.keys.length, 1);
  } finally { await f.close(); }
});

test('an Agent without the explicit delegation setting neither advertises nor executes a hallucinated agent tool', async () => {
  let children = 0;
  const f = await fixture((body, res) => {
    if (isChild(body)) { children++; reply(res, 'unexpected child'); return; }
    assert.ok(!body.tools?.some(tool => tool.function.name === 'agent'));
    reply(res, hasTool(body) ? 'finished' : [{ id: 'forbidden-child', name: 'agent', input: { prompt: 'Not authorized.' } }]);
  });
  try {
    const { subAgents: _disabled, ...definition } = f.agent.definition;
    f.p.agents.update(f.alice.id, f.agent.id, { definition }); f.p.agents.publish(f.alice.id, f.agent.id, 'public');
    const run = f.p.runs.create(f.alice.id, { instanceId: f.bind(f.alice).instance.id, input: 'do not delegate' });
    assert.equal((await f.p.runs.wait(f.alice.id, run.id, 5000)).status, 'succeeded');
    assert.equal(children, 0);
    assert.ok(f.p.runs.events(f.alice.id, run.id).some(event => event.type === 'tool_result' && (event.data as { isError?: boolean }).isError));
  } finally { await f.close(); }
});

test('a failed background child cannot be hidden by a successful parent text', async () => {
  const f = await fixture((body, res) => {
    if (isChild(body)) { res.writeHead(503).end('unavailable'); return; }
    reply(res, hasTool(body) ? 'parent claims success' : [{ id: 'failed-child', name: 'agent', input: { prompt: 'Fail explicitly.', run_in_background: true } }]);
  });
  try {
    const run = f.p.runs.create(f.alice.id, { instanceId: f.bind(f.alice).instance.id, input: 'work', maxTotalTokens: 32_000 });
    const done = await f.p.runs.wait(f.alice.id, run.id, 5000);
    assert.equal(done.status, 'failed', JSON.stringify(done));
    assert.ok(!f.p.runs.events(f.alice.id, run.id).some(event => event.type === 'succeeded'));
  } finally { await f.close(); }
});

test('reaching the native stop continuation limit cannot turn unreported background results into success', async () => {
  let parentCalls = 0, children = 0;
  const f = await fixture((body, res) => {
    if (isChild(body)) { children++; reply(res, `child-${children} done`); return; }
    parentCalls++;
    reply(res, parentCalls % 2
      ? [{ id: `delegate-${parentCalls}`, name: 'agent', input: { prompt: 'Do another bounded check.', run_in_background: true } }]
      : 'parent claims success');
  }, { maxCalls: 3, maxConcurrent: 1 });
  try {
    const run = f.p.runs.create(f.alice.id, { instanceId: f.bind(f.alice).instance.id, input: 'work', maxTotalTokens: 32_000 });
    const done = await f.p.runs.wait(f.alice.id, run.id, 5000);
    assert.equal(children, 3, 'the third delegation runs after the two native stop continuations');
    assert.equal(parentCalls, 6);
    assert.equal(done.status, 'failed', JSON.stringify(done));
    assert.equal(done.error?.code, 'sub_agent_results_incomplete');
    assert.ok(!f.p.runs.events(f.alice.id, run.id).some(event => event.type === 'succeeded'));
  } finally { await f.close(); }
});

test('native foreground and background children use each caller resources and model; background results precede final success', async () => {
  const modelKeys: string[] = [], childTools: string[][] = [];
  const f = await fixture((body, res, key) => {
    if (isChild(body)) {
      modelKeys.push(key); childTools.push(body.tools?.map(tool => tool.function.name) ?? []);
      reply(res, hasTool(body) ? 'child healthy' : [{ id: 'status', name: 'read_status', input: {} }]);
    } else if (!hasTool(body)) reply(res, [{ id: 'delegate', name: 'agent', input: { prompt: 'Check status.', description: 'Status check', run_in_background: JSON.stringify(body.messages).includes('background') } }]);
    else reply(res, JSON.stringify(body.messages).includes('child healthy') ? 'final child healthy' : 'parent waiting');
  });
  try {
    const bob = await f.p.identity.createUser('child-bob', 'sub-agent-test-password');
    const work = [f.alice, bob].map((user, index) => ({ user, run: f.p.runs.create(user.id, { instanceId: f.bind(user).instance.id, input: index ? 'background' : 'foreground', maxTotalTokens: 32_000 }) }));
    for (const { user, run } of work) {
      const done = await f.p.runs.wait(user.id, run.id, 5000);
      assert.equal(done.status, 'succeeded', JSON.stringify({ done, events: f.p.runs.events(user.id, run.id) }));
      assert.match(done.text!, /final child healthy/);
      const events = f.p.runs.events(user.id, run.id);
      const started = events.find(event => event.type === 'agent_started'), completed = events.find(event => event.type === 'agent_completed');
      assert.ok(started && completed, 'actual native parent-child lifecycle is persisted');
      assert.equal((started.data as { sessionId: string }).sessionId, run.sessionId);
      assert.equal((started.data as { toolCallId: string }).toolCallId, 'delegate');
      assert.ok(completed.sequence < events.find(event => event.type === 'succeeded')!.sequence);
      const childEvents = events.filter(event => event.type === 'child_event');
      assert.ok(childEvents.some(event => (event.data as { event: { type: string } }).event.type === 'tool_use'), 'child tool arguments are visible, not just a truncated progress label');
      assert.ok(childEvents.some(event => (event.data as { event: { type: string } }).event.type === 'tool_result'));
      assert.ok(childEvents.every(event => (event.data as { childToolCallId: string }).childToolCallId === 'delegate'));
      assert.ok(!JSON.stringify(events).includes('synthetic-'));
      assert.throws(() => f.p.runs.get(user.id === f.alice.id ? bob.id : f.alice.id, run.id));
    }
    assert.deepEqual(f.keys.sort(), ['Bearer synthetic-child-alice-tool', 'Bearer synthetic-child-bob-tool']);
    assert.ok(modelKeys.includes('Bearer synthetic-child-alice-model') && modelKeys.includes('Bearer synthetic-child-bob-model'));
    assert.ok(childTools.every(names => names.includes('read_status') && !names.includes('agent')), 'children cannot recursively delegate');
  } finally { await f.close(); }
});
