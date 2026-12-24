import { advice } from './locales/zh-CN.guidance';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FiniteDecisionClient, FiniteDecisionRequest, FiniteDecisionResult } from '@synax-ai/sdk';
import { createPlatform } from './platform';
import { createApp } from './app';

type ModelRequest = { messages: { role: string; content?: unknown }[]; tools?: { function: { name: string } }[] };
type Mode = 'normal' | 'removed' | 'write' | 'failure' | 'low' | 'wait' | 'clarify' | 'delegate' | 'fatal' | 'skill' | 'selected-skill';
const reply = (response: ServerResponse, tool?: string, args = '{}') => {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const delta = tool ? { tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: tool, arguments: args } }] } : { content: 'fixture answer' };
  response.write(`data: ${JSON.stringify({ id: 'reply', model: 'fixture-model', choices: [{ delta, finish_reason: null }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ id: 'reply', model: 'fixture-model', choices: [{ delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
};

async function fixture() {
  let mode: Mode = 'normal', release: (() => void) | undefined, entered: (() => void) | undefined;
  const requests: ModelRequest[] = [], decisions: FiniteDecisionRequest[] = [], calls: string[] = [];
  const server = createServer((request, response) => { void (async () => {
    if (request.url?.startsWith('/api/')) {
      calls.push(request.url);
      response.writeHead(mode === 'failure' ? 503 : 200, { 'content-type': 'application/json' });
      response.end(mode === 'failure' ? '{"private":"NEVER_EXPORT_TOOL_RESULT"}' : '{"healthy":true}');
      return;
    }
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as ModelRequest; requests.push(body);
    if (mode === 'fatal') { response.writeHead(503); response.end('NEVER_EXPORT_MODEL_ERROR'); return; }
    const tool = mode === 'removed' ? 'other_tool' : mode === 'write' ? 'write_tool' : mode === 'failure' ? 'read_tool' : mode === 'skill' || mode === 'selected-skill' ? 'skill' : undefined;
    reply(response, !body.messages.some(item => item.role === 'tool') ? tool : undefined, tool === 'skill' ? JSON.stringify({ name: mode === 'skill' ? 'guide:skill:private' : 'guide:skill:diagnose' }) : '{}');
  })().catch(error => response.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-guide-native-'));
  const platform = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', workspaceRoot: root, masterKey: new Uint8Array(32).fill(7), network: { allowedPrivateOrigins: [origin] },
    decision: { model: 'fixture-decision', timeoutMs: 1000, client: { async decide(request: FiniteDecisionRequest): Promise<FiniteDecisionResult> {
      decisions.push(structuredClone({ ...request, signal: undefined })); entered?.();
      if (mode === 'wait') await new Promise<void>(resolve => { release = resolve; });
      const stage = (request.state as { stage: string }).stage;
      const desired = stage === 'skills' ? 'guide:skill:diagnose' : stage === 'tools' ? (mode === 'write' ? 'write_tool' : 'read_tool') :
        stage === 'tool_error' ? 'recover' : mode === 'clarify' ? 'clarify' : mode === 'delegate' ? 'delegate' : 'direct';
      const selected = request.candidates.find(item => JSON.parse(item.description).id === desired) ?? request.candidates[0]!;
      return { status: 'selected', choice: selected.id, model: 'fixture-decision', confidence: mode === 'low' ? 0.1 : 0.95, probabilities: { [selected.id]: 1 }, usage: { inputTokens: 5, outputTokens: 1 } };
    } } as FiniteDecisionClient } });
  const user = await platform.identity.createUser('guidance-native', 'guidance-test-password');
  const refs = [];
  for (const name of ['read_tool', 'other_tool', 'write_tool']) {
    const resource = await platform.resources.create(user.id, { name, spec: { kind: 'http', name, description: `Description ${name} synthetic-bound-key`, baseURL: origin + '/api', path: name,
      method: name === 'write_tool' ? 'POST' : 'GET', sideEffects: name === 'write_tool' ? 'write' : 'read', inputSchema: { type: 'object', additionalProperties: false } } });
    await platform.resources.publish(user.id, resource.id, 'private'); refs.push({ id: resource.id, revision: 1 });
  }
  const plugin = await platform.resources.create(user.id, { name: 'guide', spec: { kind: 'plugin', name: 'guide', selection: ['guide:skill:diagnose', 'guide:skill:private', 'guide:command:check'], files: {
    'plugin.json': JSON.stringify({ name: 'guide' }),
    'skills/diagnose/SKILL.md': '---\nname: diagnose\ndescription: DIAGNOSE_CATALOG synthetic-bound-key\n---\nDIAGNOSE_BODY',
    'skills/private/SKILL.md': '---\nname: private\ndescription: PRIVATE_CATALOG\n---\nPRIVATE_BODY',
    'commands/check.md': '---\ndisable-model-invocation: true\n---\nEXPLICIT_COMMAND',
  } } });
  await platform.resources.publish(user.id, plugin.id, 'private'); refs.push({ id: plugin.id, revision: 1 });
  const connection = platform.connections.create(user.id, { name: 'model', protocol: 'openai-chat', model: 'fixture-model', baseURL: origin + '/v1', apiKey: 'synthetic-bound-key', capabilities: ['tools'] });
  const agent = platform.agents.create(user.id, { name: 'guide', description: '', definition: { instructions: 'NEVER_EXPORT_AGENT_INSTRUCTIONS', inputSchema: { type: 'string' }, resources: refs, capabilities: ['tools'] } });
  platform.agents.publish(user.id, agent.id, 'private');
  const instance = platform.instances.create(user.id, { name: 'default', agentId: agent.id, connectionId: connection.id });
  const policy = platform.invocations.policy; assert.equal(policy.enabled, true); if (!policy.enabled) throw new Error('fixture policy');
  const guidance = { context: 'Only this curated context synthetic-bound-key', consent: { policyId: policy.id, dataSharing: true as const, cost: true as const }, maxTools: 1, maxSkills: 1, advice: true, fallback: 'fail' as const };
  const app = createApp(platform), token = platform.identity.createSession(user.id).token;
  const run = async (extra: Record<string, unknown> = {}, key?: string) => {
    const response = await app.request('/v1/runs', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      body: JSON.stringify({ instanceId: instance.id, input: 'NEVER_EXPORT_TASK_INPUT', guidance, waitMs: 5000, ...extra }) });
    assert.equal(response.status, extra.waitMs === 0 ? 202 : 200, await response.clone().text());
    return response.json() as Promise<import('@ganyx/contracts').Run>;
  };
  return { platform, user, instance, agent, plugin, root, requests, decisions, calls, guidance, run,
    setMode(value: Mode) { mode = value; },
    entered() { return new Promise<void>(resolve => { entered = resolve; }); }, release() { release?.(); },
    async close() { release?.(); await platform.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); },
  };
}

test('native guidance actually narrows model tools and Skill activation while preserving commands, model binding and idempotency', async () => {
  const f = await fixture();
  try {
    const done = await f.run({}, 'guide-once'); assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
    const body = f.requests[0]!;
    assert.deepEqual(body.tools?.map(tool => tool.function.name).sort(), ['read_tool', 'skill']);
    assert.match(JSON.stringify(body.messages), /DIAGNOSE_CATALOG/); assert.doesNotMatch(JSON.stringify(body.messages), /PRIVATE_CATALOG/);
    const egress = JSON.stringify(f.decisions);
    for (const forbidden of ['synthetic-bound-key', 'NEVER_EXPORT_TASK_INPUT', 'NEVER_EXPORT_AGENT_INSTRUCTIONS', 'DIAGNOSE_BODY', 'PRIVATE_BODY']) assert.ok(!egress.includes(forbidden), forbidden);
    assert.ok(egress.includes('Only this curated context'));
    assert.deepEqual(f.decisions.map(item => (item.state as { stage: string }).stage), ['skills', 'tools', 'initial']);
    assert.equal((await f.run({}, 'guide-once')).id, done.id); assert.equal(f.decisions.length, 3);
    assert.ok(f.platform.runs.events(f.user.id, done.id).some(event => event.type === 'decision_guidance'));
    const command = await f.run({ input: '/guide:command:check value' }); assert.equal(command.status, 'succeeded');
    assert.match(JSON.stringify(f.requests.at(-1)!.messages), /EXPLICIT_COMMAND/);
    assert.deepEqual((f.platform.resources.revision(f.user.id, f.plugin.id, 1).spec as { selection: string[] }).selection, ['guide:skill:diagnose', 'guide:skill:private', 'guide:command:check']);
    assert.ok(!(await readdir(f.root, { recursive: true })).some(path => path.includes('.ganyx-plugins-')));
  } finally { await f.close(); }
});

test('a hallucinated removed tool and a selected write tool still cannot bypass native authorization or approval', async () => {
  const f = await fixture();
  try {
    for (const mode of ['removed', 'write'] as const) {
      f.setMode(mode); const done = await f.run(); assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
      assert.equal(f.calls.length, 0);
      assert.ok(f.platform.runs.events(f.user.id, done.id).some(event => event.type === 'tool_result' && (event.data as { isError?: boolean }).isError));
    }
  } finally { await f.close(); }
});

test('an explicit Skill wins over automatic narrowing, and low confidence follows only the requested fallback', async () => {
  const f = await fixture();
  try {
    const explicit = await f.run({ input: '/guide:skill:private context' }); assert.equal(explicit.status, 'succeeded');
    assert.match(JSON.stringify(f.requests.at(-1)!.messages), /PRIVATE_BODY/); assert.doesNotMatch(JSON.stringify(f.requests.at(-1)!.messages), /DIAGNOSE_CATALOG/);
    f.setMode('low'); const modelCount = f.requests.length;
    const failed = await f.run(); assert.equal(failed.status, 'failed'); assert.equal(failed.error?.code, 'decision_guidance_unavailable'); assert.equal(f.requests.length, modelCount);
    const kept = await f.run({ guidance: { ...f.guidance, fallback: 'original' } }); assert.equal(kept.status, 'succeeded');
    assert.deepEqual(f.requests.at(-1)!.tools?.map(tool => tool.function.name).sort(), ['other_tool', 'read_tool', 'skill', 'write_tool']);
    assert.ok(f.platform.runs.events(f.user.id, kept.id).some(event => event.type === 'decision_guidance' && (event.data as { reason?: string }).reason === 'low_confidence'));
  } finally { await f.close(); }
});

test('narrowed Skills are enforced by native activation, not only hidden from the catalog', async () => {
  const f = await fixture();
  try {
    f.setMode('skill'); const denied = await f.run(); assert.equal(denied.status, 'succeeded');
    assert.ok(f.platform.runs.events(f.user.id, denied.id).some(event => event.type === 'tool_result' && (event.data as { isError?: boolean }).isError));
    assert.ok(!JSON.stringify(f.requests).includes('PRIVATE_BODY'));
    f.setMode('selected-skill'); const allowed = await f.run(); assert.equal(allowed.status, 'succeeded');
    assert.match(JSON.stringify(f.requests.at(-1)!.messages), /DIAGNOSE_BODY/);
  } finally { await f.close(); }
});

test('clarification and recovery use native model messages without exporting tool results or replaying writes', async () => {
  const f = await fixture();
  try {
    f.setMode('clarify'); const clarified = await f.run(); assert.equal(clarified.status, 'succeeded'); assert.ok(JSON.stringify(f.requests.at(-1)!.messages).includes(advice.clarify));
    f.setMode('failure'); const failedTool = await f.run(); assert.equal(failedTool.status, 'succeeded', JSON.stringify(failedTool.error));
    assert.deepEqual(f.calls, ['/api/read_tool']);
    assert.ok(JSON.stringify(f.requests.at(-1)!.messages).includes(advice.recover));
    const recovery = f.decisions.find(item => (item.state as { stage: string }).stage === 'tool_error'); assert.ok(recovery);
    assert.ok(!recovery.candidates.some(item => JSON.parse(item.description).id === 'delegate'), 'disabled sub-agents are never offered');
    assert.ok(!JSON.stringify(f.decisions).includes('NEVER_EXPORT_TOOL_RESULT'));
  } finally { await f.close(); }
});

test('delegation is suggested only when enabled, and fatal recovery advice never retries the failed model request', async () => {
  const f = await fixture();
  try {
    f.platform.agents.update(f.user.id, f.agent.id, { definition: { ...f.agent.definition, subAgents: { maxCalls: 1, maxConcurrent: 1 } } });
    f.platform.agents.publish(f.user.id, f.agent.id, 'private'); f.platform.instances.update(f.user.id, f.instance.id, { revision: 2 });
    f.setMode('delegate'); const delegated = await f.run(); assert.equal(delegated.status, 'succeeded', JSON.stringify(delegated.error));
    assert.ok(JSON.stringify(f.requests.at(-1)!.messages).includes(advice.delegate));
    assert.deepEqual(f.requests.at(-1)!.tools?.map(tool => tool.function.name).sort(), ['agent', 'read_tool', 'skill']);
    const count = f.requests.length; f.setMode('fatal'); const failed = await f.run(); assert.equal(failed.status, 'failed');
    assert.equal(f.requests.length, count + 1, 'advice does not replay a request');
    assert.ok(f.decisions.some(item => (item.state as { stage: string }).stage === 'fatal_error'));
    assert.ok(!JSON.stringify(f.decisions).includes('NEVER_EXPORT_MODEL_ERROR'));
  } finally { await f.close(); }
});

test('cancellation during a decision prevents model execution and releases native Plugin effects', async () => {
  const f = await fixture();
  try {
    f.setMode('wait'); const entered = f.entered();
    const result = f.run({ waitMs: 0 }); const queued = await result; await entered;
    await f.platform.runs.cancel(f.user.id, queued.id);
    f.release();
    const cancelled = await f.platform.runs.wait(f.user.id, queued.id, 5000);
    assert.equal(cancelled.status, 'cancelled'); assert.equal(f.requests.length, 0);
    assert.ok(!(await readdir(f.root, { recursive: true })).some(path => path.includes('.ganyx-plugins-')));
  } finally { await f.close(); }
});
