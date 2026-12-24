import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { JevDecisionClient } from '@synax-ai/core';
import { createApp } from './app';
import { createPlatform } from './platform';
import { benchmarkConfigSchema, runDecisionBenchmark } from '../benchmark-decisions';

async function fixture() {
  const modelCalls: { model: string; messages: unknown }[] = [], decisions: unknown[] = [], submissions: unknown[] = [];
  let decisionMode: 'normal' | 'low' = 'normal', corruptAdmission = false, omitUsage = false, stallModel = false, failPolling = false, failCancel = false;
  const upstream = createServer((request, response) => { void (async () => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    if (request.url === '/systemone') {
      decisions.push(body);
      const math = ['sum', 'arithmetic'].includes(body.state.context);
      const choice = Object.entries(body.questions.selection.criteria).find(([, description]) => String(description).includes(math ? 'fixture-math' : 'fixture-general'))![0];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ model: 'fixture-decision', answers: { selection: { type: 'choice', choice, confidence: decisionMode === 'low' ? 0.1 : 0.98, probabilities: { [choice]: 1 } } },
        ...(omitUsage ? {} : { usage: { input_tokens: 7, output_tokens: 1 } }) }));
      return;
    }
    modelCalls.push(body);
    const messages = JSON.stringify(body.messages);
    const text = body.model === 'fixture-general' && messages.includes('uppercase') ? 'HELLO' : body.model === 'fixture-math' && /sum|plus/.test(messages) ? '5' : 'unknown';
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'reply', model: body.model, choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`);
    if (stallModel) return;
    response.end(`data: ${JSON.stringify({ id: 'reply', model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], ...(omitUsage ? {} : { usage: { prompt_tokens: 10, completion_tokens: 2 } }) })}\n\ndata: [DONE]\n\n`);
  })().catch(error => response.destroy(error)); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const upstreamAddress = upstream.address(); assert.ok(upstreamAddress && typeof upstreamAddress !== 'string');
  const upstreamOrigin = `http://127.0.0.1:${upstreamAddress.port}`;
  const root = await mkdtemp(join(tmpdir(), 'ganyx-decision-benchmark-'));
  // Only this test transport maps HTTPS to a local protocol service; production TLS remains unchanged.
  const client = new JevDecisionClient({ apiKey: 'synthetic-decision-secret', endpoint: 'https://decision.example/systemone', model: 'fixture-decision',
    fetch: async (_url, init) => fetch(`${upstreamOrigin}/systemone`, init) });
  const platform = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5), workspaceRoot: root,
    network: { allowedPrivateOrigins: [upstreamOrigin] }, decision: { client, endpoint: 'https://decision.example/systemone', model: 'fixture-decision', timeoutMs: 1000 } });
  const app = createApp(platform);
  const server = serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if ((failPolling && request.method === 'GET' && /^\/v1\/runs\//.test(path)) || (failCancel && path.endsWith('/cancel'))) return new Response('PRIVATE_UPSTREAM_ERROR', { status: 503 });
    if (request.method === 'POST' && new URL(request.url).pathname === '/v1/runs') {
      submissions.push(await request.clone().json());
      const response = await app.fetch(request);
      if (corruptAdmission) { await response.text(); return new Response('PRIVATE_RESPONSE_BODY', { headers: { 'content-type': 'application/json' } }); }
      return response;
    }
    return app.fetch(request);
  } });
  await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const user = await platform.identity.createUser('benchmark-user', 'benchmark-test-password');
  const token = platform.identity.createSession(user.id).token;
  const instances = ['general', 'math'].map(name => {
    const agent = platform.agents.create(user.id, { name, description: name, definition: { instructions: 'PRIVATE_AGENT_INSTRUCTIONS', inputSchema: { type: 'string' }, resources: [], capabilities: [] } });
    platform.agents.publish(user.id, agent.id, 'private');
    const connection = platform.connections.create(user.id, { name, protocol: 'openai-chat', baseURL: `${upstreamOrigin}/v1`, model: `fixture-${name}`, apiKey: `synthetic-model-secret-${name}`, capabilities: [] });
    return { connection, instance: platform.instances.create(user.id, { name, agentId: agent.id, connectionId: connection.id }) };
  });
  const policy = platform.invocations.policy; assert.ok(policy.enabled);
  const general = instances[0]!, math = instances[1]!;
  const config = {
    origin: `http://127.0.0.1:${address.port}`, directInstanceId: general.instance.id, instanceIds: instances.map(item => item.instance.id),
    rules: [{ includes: 'sum', instanceId: math.instance.id }],
    consent: { policyId: policy.id, dataSharing: true as const, cost: true as const },
    samples: [
      { id: 'upper', input: 'PRIVATE_INPUT uppercase hello', context: 'uppercase', expected: { text: 'HELLO' } },
      { id: 'sum', input: 'PRIVATE_INPUT sum 2 3', context: 'sum', expected: { text: '5' } },
      { id: 'paraphrase', input: 'PRIVATE_INPUT 2 plus 3', context: 'arithmetic', expected: { text: '5' } },
    ],
    connectionPrices: { [general.connection.id]: { inputPerMillion: 1, outputPerMillion: 2 }, [math.connection.id]: { inputPerMillion: 3, outputPerMillion: 4 } },
    decisionPrice: { inputPerMillion: 5, outputPerMillion: 6 },
  };
  return { platform, user, token, config, modelCalls, decisions, submissions,
    lowConfidence() { decisionMode = 'low'; }, corruptAdmission() { corruptAdmission = true; }, omitUsage() { omitUsage = true; },
    interruptPolling(uncertainCleanup = false) { stallModel = true; failPolling = true; failCancel = uncertainCleanup; },
    async configFile() { const file = join(root, 'benchmark.json'); await writeFile(file, JSON.stringify(config), { mode: 0o600 }); return file; },
    async close() {
      await platform.close(); if ('closeAllConnections' in server) server.closeAllConnections(); upstream.closeAllConnections();
      await Promise.all([server, upstream].map(target => new Promise<void>(resolve => target.close(() => resolve()))));
      await rm(root, { recursive: true, force: true });
    } };
}

test('benchmark compares the same labelled tasks through real HTTP, Cortx, Synax and Jev protocols without leaking task data', { timeout: 20_000 }, async t => {
  const f = await fixture();
  try {
    const report = await runDecisionBenchmark(f.config, { token: f.token, allowModelCalls: true });
    assert.equal(report.complete, true);
    assert.deepEqual(report.trials.slice(0, 6).map(item => item.mode), ['direct', 'rules', 'decision', 'rules', 'decision', 'direct']);
    assert.equal(report.summary.direct.successRate, 1 / 3);
    assert.equal(report.summary.rules.successRate, 2 / 3);
    assert.equal(report.summary.decision.successRate, 1);
    for (const summary of Object.values(report.summary)) {
      assert.equal(summary.attempted, 3); assert.equal(summary.planned, 3);
      assert.ok(summary.p50Ms! > 0); assert.ok(summary.p95Ms! >= summary.p50Ms!);
    }
    assert.ok(Math.abs(report.summary.direct.cost.total! - 42 / 1_000_000) < 1e-12);
    assert.ok(Math.abs(report.summary.rules.cost.total! - 66 / 1_000_000) < 1e-12);
    assert.ok(Math.abs(report.summary.decision.cost.total! - 213 / 1_000_000) < 1e-12);
    assert.equal(f.modelCalls.length, 9); assert.equal(f.decisions.length, 3);
    assert.equal(f.platform.sessions.page(f.user.id).items.length, 9, 'each trial uses an independent real Session');
    assert.ok(f.submissions.every(item => (item as { approvalMode: string }).approvalMode === 'deny'));
    assert.doesNotMatch(JSON.stringify(f.decisions), /PRIVATE_INPUT|PRIVATE_AGENT_INSTRUCTIONS|synthetic-model-secret/);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_|synthetic-|HELLO|uppercase|arithmetic/);
    assert.ok(!JSON.stringify(report).includes(f.token));
    t.diagnostic(JSON.stringify({ dataset: 'deterministic-protocol-fixture-not-real-model-evaluation', summary: report.summary }));
  } finally { await f.close(); }
});

test('explicit call permission, valid candidate references, and current consent are required before model execution', async () => {
  const f = await fixture();
  try {
    await assert.rejects(runDecisionBenchmark(f.config, { token: f.token, allowModelCalls: false }), /model_calls_not_allowed/);
    await assert.rejects(runDecisionBenchmark({ ...f.config, consent: { ...f.config.consent, policyId: 'stale' } }, { token: f.token, allowModelCalls: true }), /decision_policy_changed/);
    for (const delta of [
      { directInstanceId: 'unknown' }, { rules: [{ includes: 'sum', instanceId: 'unknown' }] }, { samples: [f.config.samples[0], f.config.samples[0]] },
      { repetitions: 0 }, { connectionPrices: { example: { inputPerMillion: -1, outputPerMillion: 1 } } },
      { origin: 'https://name:PRIVATE@example.com' }, { origin: 'http://example.com' }, { origin: 'https://example.com/path' },
    ]) assert.equal(benchmarkConfigSchema.safeParse({ ...f.config, ...delta }).success, false);
    assert.equal(f.modelCalls.length, 0); assert.equal(f.decisions.length, 0); assert.equal(f.submissions.length, 0);
  } finally { await f.close(); }
});

test('unknown prices and decision usage never become zero; estimated model usage remains labelled', async () => {
  const f = await fixture();
  try {
    f.omitUsage();
    const report = await runDecisionBenchmark({ ...f.config, samples: f.config.samples.slice(0, 1), connectionPrices: {}, decisionPrice: undefined }, { token: f.token, allowModelCalls: true });
    assert.equal(report.complete, true);
    for (const summary of Object.values(report.summary)) assert.equal(summary.cost.total, null);
    assert.equal(report.summary.direct.cost.decision, 0, 'direct has no decision request, unlike an unreported paid decision');
    assert.equal(report.summary.decision.cost.decision, null);
    assert.ok(report.trials.every(item => item.usage?.estimated === true));
  } finally { await f.close(); }
});

test('an explicitly requested low-confidence fallback counts its actual answer and preserves unknown decision cost', async () => {
  const f = await fixture();
  try {
    f.lowConfidence();
    const report = await runDecisionBenchmark({ ...f.config, samples: f.config.samples.slice(1, 2), fallbackInstanceId: f.config.directInstanceId }, { token: f.token, allowModelCalls: true });
    assert.equal(report.summary.decision.successRate, 0);
    const trial = report.trials.find(item => item.mode === 'decision')!;
    assert.equal(trial.decisionOutcome, 'fallback'); assert.equal(trial.cost.decision, null); assert.equal(trial.cost.total, null);
  } finally { await f.close(); }
});

test('uncertain admission stops further trials and never replays a potentially paid request', async () => {
  const f = await fixture();
  try {
    f.corruptAdmission();
    const report = await runDecisionBenchmark(f.config, { token: f.token, allowModelCalls: true });
    assert.equal(report.complete, false); assert.equal(report.trials.length, 1);
    assert.equal(report.trials[0]!.outcome, 'uncertain'); assert.equal(report.summary.direct.cost.total, null);
    assert.equal(f.submissions.length, 1);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_RESPONSE_BODY/);
  } finally { await f.close(); }
});

test('a lost read cancels only the known Run and reports whether cleanup is actually confirmed', { timeout: 10_000 }, async () => {
  for (const uncertainCleanup of [false, true]) {
    const f = await fixture();
    try {
      f.interruptPolling(uncertainCleanup);
      const report = await runDecisionBenchmark(f.config, { token: f.token, allowModelCalls: true });
      assert.equal(report.complete, false); assert.equal(report.trials.length, 1);
      const trial = report.trials[0]!;
      assert.equal(trial.outcome, 'uncertain'); assert.equal(trial.cleanup, uncertainCleanup ? 'uncertain' : 'terminal');
      assert.equal(f.submissions.length, 1);
      assert.equal(f.platform.runs.get(f.user.id, trial.runId!).status, uncertainCleanup ? 'running' : 'cancelled');
      assert.doesNotMatch(JSON.stringify(report), /PRIVATE_UPSTREAM_ERROR/);
    } finally { await f.close(); }
  }
});

test('the actual CLI requires opt-in, produces a report, and never prints its environment token', { timeout: 15_000 }, async () => {
  const f = await fixture();
  const execute = promisify(execFile), entry = fileURLToPath(new URL('../benchmark-decisions.ts', import.meta.url));
  try {
    const configFile = await f.configFile();
    const options = { env: { ...process.env, GANYX_BENCHMARK_TOKEN: f.token }, timeout: 10_000 };
    await assert.rejects(execute(process.execPath, ['--import', 'tsx', entry, configFile], options), error => {
      const failure = error as Error & { stdout: string; stderr: string };
      assert.equal(failure.stdout, ''); assert.match(failure.stderr, /--allow-model-calls/);
      assert.ok(!failure.stderr.includes(f.token)); return true;
    });
    assert.equal(f.submissions.length, 0);
    const output = await execute(process.execPath, ['--import', 'tsx', entry, configFile, '--allow-model-calls'], options);
    const report = JSON.parse(output.stdout);
    assert.equal(report.complete, true); assert.equal(report.trials.length, 9); assert.equal(output.stderr, '');
    assert.equal(report.summary.decision.successRate, 1); assert.ok(!output.stdout.includes(f.token));
  } finally { await f.close(); }
});

test('structured equality ignores object order, wrong answers and failed Runs do not score as correct', async () => {
  let calls = 0;
  const policy = { enabled: true, id: 'fixture-policy', model: 'fixture-decision', provider: 'fixture', endpoint: 'https://decision.example',
    dataNotice: 'fixture', costNotice: 'fixture', timeoutMs: 1000, minimumConfidence: 0.8 };
  const server = serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname === '/v1/decision-policy') return Response.json(policy);
    const body = await request.json() as { input: unknown };
    calls++;
    return Response.json({ id: `run_${calls}`, instanceId: 'inst_one', sessionId: `session_${calls}`, agentId: 'agent_one', revision: 1,
      connectionId: 'conn_one', credentialRevision: 1, model: 'fixture', status: calls === 3 ? 'failed' : 'succeeded', input: body.input,
      output: { count: calls === 2 ? 4 : 5, ok: true }, createdAt: Date.now(), completedAt: Date.now(), approvalMode: 'deny' });
  } });
  await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  try {
    const report = await runDecisionBenchmark({ origin: `http://127.0.0.1:${address.port}`, instanceIds: ['inst_one'], directInstanceId: 'inst_one',
      consent: { policyId: policy.id, dataSharing: true, cost: true }, samples: [{ id: 'structured', input: 'task', context: 'curated', expected: { output: { ok: true, count: 5 } } }],
    }, { token: 'synthetic-token', allowModelCalls: true });
    assert.equal(report.complete, true);
    assert.deepEqual(report.trials.map(item => item.outcome), ['correct', 'incorrect', 'run_failed']);
    assert.equal(report.summary.direct.successRate, 1); assert.equal(report.summary.rules.successRate, 0); assert.equal(report.summary.decision.successRate, 0);
  } finally { if ('closeAllConnections' in server) server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
