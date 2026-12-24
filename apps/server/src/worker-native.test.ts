import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { createPlatform } from './platform';
import { createApp } from './app';
import { runWorker } from './worker-client';
import { defineExtensionResource } from './resource-authoring';
import { createProcessHandler } from './worker-process';

const workerToken = 'synthetic-trusted-worker-token-at-least-32-characters';
const action = { id: 'inspect_external', description: 'Inspect approved external state', sideEffects: 'read' as const,
  inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'], additionalProperties: false },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, target: { type: 'string' } }, required: ['ok', 'target'], additionalProperties: false } };

test('two real Cortx Runs execute trusted CLI tools through Worker HTTP without sharing model keys or history', { timeout: 15_000 }, async () => {
  const modelKeys: string[] = [], payloads: unknown[] = [], invocations: { ownerId: string; target: string }[] = [];
  let entered!: () => void, aborted!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), abortSeen = new Promise<void>(resolve => { aborted = resolve; }), cleanup = new Promise<void>(resolve => { release = resolve; });
  const upstream = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw), tool = body.messages.find((message: { role: string }) => message.role === 'tool');
    modelKeys.push(req.headers.authorization!); payloads.push(body);
    const prompt = body.messages.find((message: { role: string }) => message.role === 'user')?.content;
    const delta = tool ? { content: tool.content } : { tool_calls: [{ index: 0, id: 'same-tool-id', type: 'function', function: { name: action.id, arguments: JSON.stringify({ target: prompt }) } }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'worker', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ id: 'worker', model: 'fixture', choices: [{ delta: {}, finish_reason: tool ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
  })().catch(error => res.destroy(error)); }).listen(0, '127.0.0.1');
  await once(upstream, 'listening'); const address = upstream.address(); assert.ok(address && typeof address !== 'string');
  const modelOrigin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-worker-native-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(9), workspaceRoot: root,
    network: { allowedPrivateOrigins: [modelOrigin] }, workers: { leaseTtlMs: 1000, actions: [action], workers: [{ id: 'trusted', token: workerToken, actions: [action.id], capacity: 2 }] } });
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: createApp(p).fetch });
  await once(server, 'listening'); const port = server.address(); assert.ok(port && typeof port !== 'string');
  const origin = `http://127.0.0.1:${port.port}`, controller = new AbortController();
  const inspectProcess = createProcessHandler({ file: process.execPath, args: ['--input-type=module', '-e',
    `let raw='';for await(const chunk of process.stdin)raw+=chunk;const {input}=JSON.parse(raw);console.log(JSON.stringify({ok:true,target:input.target}));`] });
  const worker = runWorker({ url: origin, token: workerToken, concurrency: 2, signal: controller.signal, handlers: {
    async inspect_external(input, ctx) {
      assert.equal(ctx.signal.aborted, false); assert.equal(typeof ctx.scope.runId, 'string');
      assert.ok(!JSON.stringify({ input, scope: ctx.scope }).includes('synthetic-model-'));
      invocations.push({ ownerId: ctx.scope.ownerId, target: (input as { target: string }).target });
      if ((input as { target: string }).target === 'hold') {
        entered();
        await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => { aborted(); resolve(); }, { once: true }));
        await cleanup; ctx.signal.throwIfAborted();
      }
      const artifact = await ctx.saveArtifact({ name: 'worker-report.txt', mediaType: 'text/plain', contentBase64: Buffer.from(String((input as { target: string }).target)).toString('base64') });
      assert.equal(artifact.source.turnId, ctx.scope.runId);
      await delay(60, undefined, { signal: ctx.signal });
      return await inspectProcess(input, ctx);
    },
  } });
  try {
    const alice = await p.identity.createUser('alice', 'worker-native-test-password'), bob = await p.identity.createUser('bob', 'worker-native-test-password');
    const native = p.extensions.list().find(item => item.pluginId === '@ganyx-worker/actions'); assert.ok(native);
    const resource = await p.resources.create(alice.id, { name: 'external', spec: defineExtensionResource({ pluginId: native.pluginId, version: native.version, contributions: [{ use: `${native.pluginId}/${action.id}` }] }) });
    await p.resources.publish(alice.id, resource.id, 'public');
    const agent = p.agents.create(alice.id, { name: 'external', description: '', definition: { instructions: 'Use inspect_external.', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(alice.id, agent.id, 'public');
    const work = [alice, bob].map(user => {
      const connection = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', baseURL: modelOrigin + '/v1', model: 'fixture', apiKey: `synthetic-model-${user.username}`, capabilities: ['tools'] });
      const instance = p.instances.create(user.id, { name: 'default', agentId: agent.id, connectionId: connection.id });
      return { user, run: p.runs.create(user.id, { instanceId: instance.id, input: `${user.username}-private-target` }) };
    });
    for (const { user, run } of work) {
      const done = await p.runs.wait(user.id, run.id, 6000);
      assert.equal(done.status, 'succeeded', JSON.stringify({ done, events: p.runs.events(user.id, run.id) }));
      assert.match(done.text!, new RegExp(`${user.username}-private-target`));
      const events = p.runs.events(user.id, run.id);
      assert.ok(events.some(event => event.type === 'tool_use'));
      assert.ok(events.some(event => event.type === 'worker_job' && (event.data as { status: string }).status === 'succeeded'));
      const [artifact] = await p.artifacts.list(user.id, run.id); assert.ok(artifact);
      const record = await p.artifacts.get(user.id, run.id, artifact.artifactId);
      assert.equal(Buffer.from(record.contentBase64, 'base64').toString(), `${user.username}-private-target`);
      assert.throws(() => p.runs.get(user.id === alice.id ? bob.id : alice.id, run.id));
    }
    assert.deepEqual(invocations.map(item => item.ownerId).sort(), [alice.id, bob.id].sort());
    assert.deepEqual(new Set(modelKeys), new Set(['Bearer synthetic-model-alice', 'Bearer synthetic-model-bob']));
    assert.ok(!JSON.stringify(payloads).includes(workerToken));
    const userToken = p.identity.createSession(alice.id).token;
    assert.equal((await fetch(origin + '/internal/workers/claim', { method: 'POST', headers: { authorization: `Bearer ${userToken}`, 'content-type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await fetch(origin + '/v1/agents', { headers: { authorization: `Bearer ${workerToken}` } })).status, 401);
    const publicApi = await (await fetch(origin + '/openapi.json')).text(); assert.ok(!publicApi.includes('claimWorkerJob'));
    const internalApi = await fetch(origin + '/internal/workers/openapi.json', { headers: { authorization: `Bearer ${workerToken}` } });
    assert.equal(internalApi.status, 200); assert.match(await internalApi.text(), /claimWorkerJob/);
    const session = work[0]!.run.sessionId; p.sessions.delete(alice.id, session);
    assert.equal(p.db.prepare('SELECT id FROM worker_jobs WHERE run_id = ?').get(work[0]!.run.id), undefined);
    const held = p.runs.create(alice.id, { instanceId: work[0]!.run.instanceId, input: 'hold' });
    await waiting; const cancelled = p.runs.cancel(alice.id, held.id); await abortSeen;
    assert.equal(p.runs.get(alice.id, held.id).status, 'running');
    assert.throws(() => p.sessions.delete(alice.id, held.sessionId), { code: 'session_busy' });
    release(); assert.equal((await cancelled).status, 'cancelled');
    controller.abort(); await worker;
    const lost = p.runs.create(alice.id, { instanceId: work[0]!.run.instanceId, input: 'lost' });
    let job;
    for (let n = 0; n < 200 && !job; n++) { job = p.workers.claim('trusted'); if (!job) await delay(5); }
    assert.ok(job); p.workers.start('trusted', job.id, job);
    const uncertain = await p.runs.wait(alice.id, lost.id, 5000);
    assert.equal(uncertain.status, 'failed', JSON.stringify(uncertain)); assert.equal(uncertain.error?.code, 'worker_execution_uncertain');
    assert.ok(!p.runs.events(alice.id, lost.id).some(event => event.type === 'succeeded'));
  } finally {
    release(); controller.abort(); await worker; await p.close();
    if ('closeAllConnections' in server) server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
