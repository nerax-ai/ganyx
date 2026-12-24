import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { JevDecisionClient } from '@synax-ai/core';
import type { FiniteDecisionClient, FiniteDecisionRequest, FiniteDecisionResult } from '@synax-ai/sdk';
import { createApp } from './app';
import { createPlatform } from './platform';

const selected = (id: string): FiniteDecisionResult => ({ status: 'selected', choice: id, confidence: 0.95, probabilities: { [id]: 1 }, model: 'fixture-decision', usage: { inputTokens: 7, outputTokens: 1 } });
async function setup(decide?: (request: FiniteDecisionRequest) => Promise<FiniteDecisionResult>, timeoutMs = 100) {
  let executions = 0;
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(4),
    ...(decide ? { decision: { client: { decide } as FiniteDecisionClient, endpoint: 'https://decision.example/v1/systemone', model: 'fixture-decision', provider: 'Test decision', timeoutMs } } : {}),
    executor: { async execute() { executions++; return { text: 'answer', messages: [], usage: { inputTokens: 2, outputTokens: 1 } }; } } });
  const alice = await p.identity.createUser('decision-alice', 'decision-password-123');
  const bob = await p.identity.createUser('decision-bob', 'decision-password-123');
  const token = p.identity.createSession(alice.id).token;
  const app = createApp(p);
  const call = (path: string, method = 'GET', body?: unknown, key?: string, credential = token, signal?: AbortSignal) => app.request(path, {
    method, signal, headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const add = (owner = alice.id, name = 'one') => {
    const agent = p.agents.create(owner, { name, description: `Description ${name}`, definition: { instructions: 'PRIVATE instructions never sent to decision', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    p.agents.publish(owner, agent.id, 'private');
    const connection = p.connections.create(owner, { name, model: `model-${name}`, protocol: 'openai-chat', baseURL: 'https://llm.example/v1', apiKey: `PRIVATE-key-${name}`, capabilities: [] });
    const instance = p.instances.create(owner, { name, agentId: agent.id, connectionId: connection.id, isDefault: true });
    return { agent, connection, instance };
  };
  const first = add();
  const policyResponse = await call('/v1/decision-policy');
  const policy = await policyResponse.json();
  const selection = (ids = [first.instance.id], extra: Record<string, unknown> = {}) => ({ instanceIds: ids, context: 'Only this curated routing context may leave the platform', consent: { policyId: policy.id, dataSharing: true, cost: true }, ...extra });
  return { p, alice, bob, token, call, add, first, policyResponse, policy, selection, executions: () => executions };
}

test('direct invocation needs no decision provider or consent; disabled auto selection fails explicitly', async () => {
  const s = await setup();
  try {
    assert.equal(s.policyResponse.status, 200);
    assert.deepEqual(s.policy, { enabled: false });
    assert.equal((await s.call('/v1/runs', 'POST', { instanceId: s.first.instance.id, input: 'direct', waitMs: 5000 })).status, 200);
    const response = await s.call('/v1/runs', 'POST', { selection: s.selection(undefined, { consent: { policyId: 'disabled', dataSharing: true, cost: true } }), input: 'auto' });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'decision_disabled');
    assert.equal(s.executions(), 1);
  } finally { await s.p.close(); }
});

test('selection filters ownership and Token scopes before egress, omits input/secrets, and records the decision on the same Run', async () => {
  const requests: FiniteDecisionRequest[] = [];
  const s = await setup(async request => { requests.push(request); return selected(request.candidates[0]!.id); });
  try {
    assert.equal(s.policy.enabled, true);
    assert.equal(s.policy.endpoint, 'https://decision.example/v1/systemone');
    const second = s.add(s.alice.id, 'two'), foreign = s.add(s.bob.id, 'foreign');
    const appToken = s.p.tokens.create(s.alice.id, { name: 'only-one', agentIds: [s.first.agent.id], scopes: ['runs:read', 'runs:write'], expiresInDays: 1 });
    const response = await s.call('/v1/runs', 'POST', { selection: s.selection([foreign.instance.id, second.instance.id, s.first.instance.id]), input: 'PRIVATE input never sent to decision', waitMs: 5000 }, 'auto-one', appToken.token);
    assert.equal(response.status, 200, await response.clone().text());
    const run = await response.json();
    assert.equal(run.instanceId, s.first.instance.id);
    assert.deepEqual(requests[0]!.candidates.map(candidate => candidate.id), [s.first.instance.id]);
    const egress = JSON.stringify(requests);
    assert.ok(!egress.includes('PRIVATE'));
    assert.ok(!egress.includes('Description one'), 'a runs-only Token cannot export definition metadata');
    assert.ok(egress.includes('Only this curated'));
    assert.equal(run.decision.outcome, 'selected');
    assert.deepEqual(run.decision.usage, { inputTokens: 7, outputTokens: 1 });
    assert.equal(s.p.runs.page(s.alice.id).items.length, 1);
    assert.ok(s.p.runs.events(s.alice.id, run.id).some(event => event.type === 'decision'));
    const repeated = await s.call('/v1/runs', 'POST', { selection: s.selection([foreign.instance.id, second.instance.id, s.first.instance.id]), input: 'PRIVATE input never sent to decision' }, 'auto-one', appToken.token);
    assert.equal((await repeated.json()).id, run.id);
    assert.equal(requests.length, 1, 'persistent idempotency avoids repeated paid decisions');
  } finally { await s.p.close(); }
});

test('consent, stale policies, invalid inputs and empty authorized candidates reject without a paid decision', async () => {
  let calls = 0;
  const s = await setup(async request => { calls++; return selected(request.candidates[0]!.id); });
  try {
    const foreign = s.add(s.bob.id, 'foreign');
    for (const body of [
      { selection: s.selection(undefined, { consent: { policyId: s.policy.id, dataSharing: false, cost: true } }), input: 'hello' },
      { selection: s.selection(undefined, { consent: { policyId: 'stale', dataSharing: true, cost: true } }), input: 'hello' },
      { selection: s.selection([foreign.instance.id]), input: 'hello' },
      { selection: s.selection(), input: { invalid: true } },
      { selection: s.selection(), input: 'hello', sessionId: 'must-use-returned-instance-for-followups' },
    ]) assert.ok([400, 409, 422].includes((await s.call('/v1/runs', 'POST', body)).status));
    assert.equal(calls, 0);
    assert.equal(s.executions(), 0);
  } finally { await s.p.close(); }
});

test('low confidence, invalid choices and timeout never silently fall back; explicit authorized fallback is traced', async () => {
  let mode: 'low' | 'invalid' | 'timeout' = 'low';
  const s = await setup(async () => {
    if (mode === 'timeout') return new Promise(() => {});
    return mode === 'invalid' ? selected('not-a-candidate') : { ...selected(s.first.instance.id), confidence: 0.2 };
  });
  try {
    for (mode of ['low', 'invalid', 'timeout'] as const) {
      const response = await s.call('/v1/runs', 'POST', { selection: s.selection(), input: mode });
      assert.equal(response.status, 422);
      assert.equal((await response.json()).error.code, 'decision_unavailable');
    }
    mode = 'low';
    const response = await s.call('/v1/runs', 'POST', { selection: s.selection(undefined, { fallbackInstanceId: s.first.instance.id }), input: 'fallback', waitMs: 5000 });
    assert.equal(response.status, 200);
    const run = await response.json();
    assert.equal(run.decision.outcome, 'fallback');
    assert.equal(run.decision.reason, 'low_confidence');
    assert.equal(s.executions(), 1);
  } finally { await s.p.close(); }
});

test('concurrent retries share one decision, conflicts reject early, and revocation during decision prevents model execution', { timeout: 5000 }, async () => {
  let release!: () => void, entered!: () => void, calls = 0;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const s = await setup(async request => { calls++; entered(); await barrier; return selected(request.candidates[0]!.id); });
  try {
    const body = { selection: s.selection(), input: 'first' };
    const one = s.call('/v1/runs', 'POST', body, 'same-key');
    await started;
    const two = s.call('/v1/runs', 'POST', body, 'same-key');
    assert.equal((await s.call('/v1/runs', 'POST', { ...body, input: 'different' }, 'same-key')).status, 409);
    assert.equal((await s.call('/v1/runs', 'POST', { instanceId: s.first.instance.id, input: 'direct-conflict' }, 'same-key')).status, 409);
    s.p.connections.update(s.alice.id, s.first.connection.id, { apiKey: 'rotated-during-decision' });
    release();
    const responses = await Promise.all([one, two]);
    assert.ok(responses.every(response => response.status === 409));
    assert.equal(calls, 1);
    assert.equal(s.executions(), 0);
  } finally { release(); await s.p.close(); }
});

test('real Synax Jev protocol routes to a different Agent/model once across concurrent API retries', { timeout: 5000 }, async () => {
  const received: { authorization?: string; path?: string; value: { state: unknown; questions: { selection: { criteria: Record<string, string> } } } }[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    received.push({ authorization: request.headers.authorization, path: request.url, value });
    await delay(20);
    const choice = Object.keys(value.questions.selection.criteria).at(-1)!;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ model: 'fixture-decision', answers: { selection: { type: 'choice', choice, confidence: 0.98, probabilities: { [choice]: 1 } } }, usage: { input_tokens: 10, output_tokens: 1 } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as import('node:net').AddressInfo;
  // Only the test transport maps HTTPS to this local fixture. Production transport pins and validates HTTPS itself.
  const client = new JevDecisionClient({ apiKey: 'synthetic-decision-key', model: 'fixture-decision',
    endpoint: 'https://decision.example/v1/systemone', fetch: async (_url, init) => fetch(`http://127.0.0.1:${address.port}/v1/systemone`, init) });
  const s = await setup(request => client.decide(request), 2000);
  try {
    const second = s.add(s.alice.id, 'specialist');
    assert.equal((await s.call('/v1/runs', 'POST', { instanceId: s.first.instance.id, input: 'explicit', waitMs: 5000 })).status, 200);
    assert.equal(received.length, 0, 'explicit bindings never invoke the decision model');
    const body = { selection: s.selection([s.first.instance.id, second.instance.id]), input: 'auto', waitMs: 5000 };
    const responses = await Promise.all([s.call('/v1/runs', 'POST', body, 'concurrent-success'), s.call('/v1/runs', 'POST', body, 'concurrent-success')]);
    assert.ok(responses.every(response => response.status === 200));
    const runs = await Promise.all(responses.map(response => response.json()));
    assert.equal(runs[0].id, runs[1].id);
    assert.equal(runs[0].agentId, second.agent.id);
    assert.equal(runs[0].model, second.connection.model);
    assert.equal(received.length, 1);
    assert.equal(received[0]!.authorization, 'Bearer synthetic-decision-key');
    assert.equal(received[0]!.path, '/v1/systemone');
    assert.deepEqual(received[0]!.value.state, { context: body.selection.context });
    assert.deepEqual(runs[0].decision.usage, { inputTokens: 10, outputTokens: 1 });
  } finally { await s.p.close(); server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test('request cancellation and identity revocation during selection cannot create a Run', { timeout: 5000 }, async () => {
  let entered!: () => void, release!: () => void;
  let started = new Promise<void>(resolve => { entered = resolve; });
  const s = await setup(async request => { entered(); await new Promise<void>(resolve => { release = resolve; }); return selected(request.candidates[0]!.id); });
  try {
    const controller = new AbortController();
    const response = s.call('/v1/runs', 'POST', { selection: s.selection(), input: 'cancel' }, undefined, s.token, controller.signal);
    await started;
    controller.abort();
    assert.equal((await response).status, 409);
    release();
    await delay(1);
    started = new Promise<void>(resolve => { entered = resolve; });
    const revoked = s.call('/v1/runs', 'POST', { selection: s.selection(), input: 'revoked' });
    await started;
    s.p.identity.revokeSession(s.token);
    release();
    assert.equal((await revoked).status, 401);
    assert.equal(s.p.runs.page(s.alice.id).items.length, 0);
  } finally { release?.(); await s.p.close(); }
});

test('the shared invocation service enforces write scope itself, not only through HTTP middleware', async () => {
  const s = await setup();
  try {
    const application = s.p.tokens.create(s.alice.id, { name: 'read-only-app', agentIds: [s.first.agent.id], scopes: ['runs:read'] });
    const auth = s.p.auth.resolve(application.token, 'bearer');
    await assert.rejects(s.p.invocations.invoke(auth, { instanceId: s.first.instance.id, input: 'must not run' }), { code: 'token_scope_denied' });
    assert.equal(s.executions(), 0);
  } finally { await s.p.close(); }
});

test('routing metadata and explicit context redact known candidate model credentials before decision egress', async () => {
  const requests: FiniteDecisionRequest[] = [];
  const s = await setup(async request => { requests.push(request); return selected(request.candidates[0]!.id); });
  try {
    s.p.agents.update(s.alice.id, s.first.agent.id, { description: 'Route PRIVATE-key-one safely' });
    s.p.agents.publish(s.alice.id, s.first.agent.id, 'private');
    s.p.instances.update(s.alice.id, s.first.instance.id, { revision: 2 });
    const response = await s.call('/v1/runs', 'POST', { selection: s.selection(undefined, { context: 'Curated PRIVATE-key-one context' }), input: 'private', waitMs: 5000 });
    assert.equal(response.status, 200);
    assert.ok(!JSON.stringify(requests).includes('PRIVATE-key-one'));
    assert.ok(JSON.stringify(requests).includes('Curated'));
  } finally { await s.p.close(); }
});
