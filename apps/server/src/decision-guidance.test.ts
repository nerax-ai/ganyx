import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FiniteDecisionClient, FiniteDecisionResult } from '@synax-ai/sdk';
import { createRunSchema } from '@ganyx/contracts';
import { DecisionService } from './decision';
import { createPlatform } from './platform';
import { createApp } from './app';

const chosen = (choice = 'one'): FiniteDecisionResult => ({ status: 'selected', choice, model: 'fixture-decision', confidence: 0.95, probabilities: { [choice]: 1 } });

test('all finite decision consumers reject invalid choices, confidence, probabilities and usage at the shared boundary', async () => {
  for (const invalid of [
    chosen('foreign'), { ...chosen(), model: 'wrong-model' }, { ...chosen(), confidence: NaN },
    { ...chosen(), probabilities: { one: 0.1 } }, { ...chosen(), probabilities: { one: 0.1, two: 0.9 } },
    { ...chosen(), probabilities: { one: 0.9, foreign: 0.1 } },
    { ...chosen(), usage: { inputTokens: -1, outputTokens: 0 } },
    { status: 'unavailable', reason: 'invented-provider-reason' },
  ]) {
    const service = new DecisionService({ client: { async decide() { return invalid as FiniteDecisionResult; } } as FiniteDecisionClient, model: 'fixture-decision' });
    assert.deepEqual(await service.decide({ question: 'choose', state: {}, candidates: [{ id: 'one', description: 'one' }, { id: 'two', description: 'two' }] }), { status: 'unavailable', reason: 'invalid_result' });
  }
  const low = new DecisionService({ client: { async decide() { return { ...chosen(), confidence: 0.2 }; } } as FiniteDecisionClient, model: 'fixture-decision' });
  assert.deepEqual(await low.decide({ question: 'choose', state: {}, candidates: [{ id: 'one', description: 'one' }] }), { status: 'unavailable', reason: 'low_confidence' });
});

test('guidance is opt-in, bounded, explicit about fallback and covered by the Run request contract', () => {
  const input = { instanceId: 'instance', input: 'private-input', guidance: { context: 'curated', consent: { policyId: 'current', dataSharing: true, cost: true }, maxTools: 1, maxSkills: 1, advice: true, fallback: 'fail' } };
  assert.equal(createRunSchema.parse(input).guidance?.maxTools, 1);
  for (const change of [{ maxTools: 0 }, { maxTools: 9 }, { maxSkills: 9 }, { advice: false, maxTools: undefined, maxSkills: undefined }, { fallback: undefined }, { consent: { policyId: 'current', dataSharing: false, cost: true } }])
    assert.equal(createRunSchema.safeParse({ ...input, guidance: { ...input.guidance, ...change } }).success, false);
  assert.equal(createRunSchema.parse({ instanceId: 'instance', input: 'direct' }).guidance, undefined);
});

test('guidance admission requires an enabled current policy and metadata scope before running or paying for decisions', async () => {
  let executions = 0, decisions = 0;
  const platform = createPlatform({ databasePath: ':memory:', masterKey: new Uint8Array(32).fill(4), publicOrigin: 'https://ganyx.example',
    decision: { model: 'fixture-decision', client: { async decide() { decisions++; return chosen(); } } as FiniteDecisionClient },
    executor: { async execute() { executions++; return { text: 'done', messages: [] }; } } });
  try {
    const owner = await platform.identity.createUser('guide-owner', 'guide-test-password'), user = await platform.identity.createUser('guide-user', 'guide-test-password');
    const agent = platform.agents.create(owner.id, { name: 'guide', description: '', definition: { instructions: 'private', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    platform.agents.publish(owner.id, agent.id, 'private');
    platform.agents.grant(owner.id, agent.id, user.id, ['use']);
    const connection = platform.connections.create(user.id, { name: 'model', protocol: 'openai-chat', baseURL: 'https://llm.example/v1', model: 'fixture', apiKey: 'synthetic-key', capabilities: [] });
    const instance = platform.instances.create(user.id, { name: 'personal', agentId: agent.id, connectionId: connection.id });
    const app = createApp(platform), credential = platform.identity.createSession(user.id).token;
    const call = (body: unknown, token = credential) => app.request('/v1/runs', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const policy = platform.invocations.policy;
    assert.equal(policy.enabled, true); if (!policy.enabled) return;
    const guidance = { context: 'curated', consent: { policyId: policy.id, dataSharing: true, cost: true }, advice: true, fallback: 'fail' };
    assert.equal((await call({ instanceId: instance.id, input: 'private', guidance })).status, 403, 'use is not permission to export definition metadata');
    platform.agents.grant(owner.id, agent.id, user.id, ['view', 'use']);
    const token = platform.tokens.create(user.id, { name: 'runs-only', agentIds: [agent.id], scopes: ['runs:write'] });
    assert.equal((await call({ instanceId: instance.id, input: 'private', guidance }, token.token)).status, 403);
    assert.equal((await call({ instanceId: instance.id, input: 'private', guidance: { ...guidance, consent: { ...guidance.consent, policyId: 'stale' } } })).status, 409);
    assert.equal(executions, 0); assert.equal(decisions, 0);
    assert.equal((await call({ instanceId: instance.id, input: 'direct', waitMs: 5000 })).status, 200, 'direct invocation retains its existing permissions');
  } finally { await platform.close(); }
});
