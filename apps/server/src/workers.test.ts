import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createPlatform, type Platform } from './platform';
import { createWorkerApp } from './worker-routes';
import { createApp } from './app';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const tokenA = 'synthetic-worker-a-token-with-at-least-32-characters';
const tokenB = 'synthetic-worker-b-token-with-at-least-32-characters';
async function fixture(leaseTtlMs = 500, databasePath = ':memory:') {
  let p: Platform;
  p = createPlatform({ databasePath, publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3),
    workers: { leaseTtlMs, actions: [{ id: 'inspect', description: 'Read approved external state', sideEffects: 'read',
      inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } }],
      workers: [{ id: 'first', token: tokenA, actions: ['inspect'], capacity: 1 }, { id: 'second', token: tokenB, actions: ['inspect'], capacity: 1 }] },
    executor: { async execute(request) {
      const output = await p.workers.dispatch(request.sessionId, 'tool-1', 'inspect', { target: request.input }, { signal: request.signal });
      return { text: JSON.stringify(output), messages: [], usage: { inputTokens: 1, outputTokens: 1 } };
    } } });
  const user = await p.identity.createUser('worker-owner', 'worker-test-password');
  const agent = p.agents.create(user.id, { name: 'worker-agent', description: '', definition: { instructions: 'Inspect.', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
  p.agents.publish(user.id, agent.id, 'public');
  const connection = p.connections.create(user.id, { name: 'private', protocol: 'openai-chat', baseURL: 'https://example.com/v1', model: 'fixture', apiKey: 'synthetic-user-model-key', capabilities: [] });
  const instance = p.instances.create(user.id, { agentId: agent.id, connectionId: connection.id, name: 'default' });
  return { p, user, instance, start: (input = 'service') => p.runs.create(user.id, { instanceId: instance.id, input }),
    async claim(worker = 'first') {
      for (let attempt = 0; attempt < 100; attempt++) { const job = p.workers.claim(worker); if (job) return job; await delay(5); }
      assert.fail('expected a real Run to submit an external job');
    } };
}

test('external jobs belong to the same Run, with exclusive capacity and no model credentials or duplicate dispatch', async () => {
  const f = await fixture();
  try {
    const run = f.start(), job = await f.claim();
    assert.equal(job.scope.runId, run.id); assert.equal(job.scope.ownerId, f.user.id); assert.deepEqual(job.input, { target: 'service' });
    assert.ok(!JSON.stringify(job).includes('synthetic-user-model-key'));
    assert.equal(f.p.workers.claim('first'), null);
    assert.throws(() => f.p.workers.start('second', job.id, job), { code: 'worker_lease_conflict' });
    f.p.workers.start('first', job.id, job);
    assert.equal(f.p.workers.heartbeat('first', job.id, job).cancelled, false);
    await assert.rejects(f.p.workers.dispatch(run.sessionId, 'tool-1', 'inspect', { target: 'again' }), { code: 'worker_call_conflict' });
    f.p.workers.complete('first', job.id, { ...job, outcome: 'succeeded', output: { ok: true } });
    assert.equal((await f.p.runs.wait(f.user.id, run.id, 1000)).status, 'succeeded');
    assert.throws(() => f.p.workers.complete('first', job.id, { ...job, outcome: 'succeeded', output: { ok: true } }), { code: 'worker_lease_conflict' });
    const row = f.p.db.prepare('SELECT * FROM worker_jobs').get();
    assert.ok(!JSON.stringify(row).includes(job.leaseToken));
    assert.ok(!JSON.stringify(row).includes('service'));
    assert.ok(f.p.runs.events(f.user.id, run.id).some(event => event.type === 'worker_job' && (event.data as { status: string }).status === 'succeeded'));
  } finally { await f.p.close(); }
});

test('an expired unstarted lease is fenced and reclaimable, but an expired started job is uncertain and never repeated', async () => {
  const f = await fixture(150);
  try {
    const run = f.start(), old = await f.claim();
    await delay(190);
    const current = await f.claim('second');
    assert.equal(current.id, old.id); assert.ok(current.fence > old.fence);
    assert.throws(() => f.p.workers.start('first', old.id, old), { code: 'worker_lease_conflict' });
    assert.throws(() => f.p.workers.heartbeat('first', old.id, old), { code: 'worker_lease_conflict' });
    f.p.workers.start('second', current.id, current);
    await delay(250);
    const done = await f.p.runs.wait(f.user.id, run.id, 1000);
    assert.equal(done.status, 'failed'); assert.equal(done.error?.code, 'worker_execution_uncertain');
    assert.equal(f.p.workers.claim('first'), null);
    assert.throws(() => f.p.workers.complete('second', current.id, { ...current, outcome: 'succeeded', output: { ok: true } }), { code: 'worker_lease_conflict' });
    f.p.sessions.delete(f.user.id, run.sessionId);
    f.start('fresh'); await delay(10);
    assert.equal(f.p.workers.claim('second'), null, 'a worker with unconfirmed old processes cannot silently regain capacity');
    const next = await f.claim('first'); f.p.workers.start('first', next.id, next); f.p.workers.complete('first', next.id, { ...next, outcome: 'succeeded', output: { ok: true } });
  } finally { await f.p.close(); }
});

test('revoking one user model cancels only that users external work and does not expose credentials in worker input', async () => {
  const f = await fixture(1000);
  try {
    const bob = await f.p.identity.createUser('bob', 'worker-test-password');
    const model = f.p.connections.create(bob.id, { name: 'model', protocol: 'openai-chat', baseURL: 'https://example.com/v1', model: 'fixture', apiKey: 'synthetic-bob-model-key', capabilities: [] });
    const instance = f.p.instances.create(bob.id, { name: 'default', agentId: f.instance.agentId, connectionId: model.id });
    const aliceRun = f.start('synthetic-user-model-key'), bobRun = f.p.runs.create(bob.id, { instanceId: instance.id, input: 'bob-private' });
    const aliceJob = await f.claim(), bobJob = await f.claim('second');
    assert.ok(!JSON.stringify(aliceJob).includes('synthetic-user-model-key'));
    assert.equal(aliceJob.scope.ownerId, f.user.id); assert.equal(bobJob.scope.ownerId, bob.id);
    f.p.workers.start('first', aliceJob.id, aliceJob); f.p.workers.start('second', bobJob.id, bobJob);
    f.p.connections.update(f.user.id, f.instance.connectionId, { enabled: false });
    assert.equal(f.p.workers.heartbeat('first', aliceJob.id, aliceJob).cancelled, true);
    assert.equal(f.p.workers.heartbeat('second', bobJob.id, bobJob).cancelled, false);
    f.p.workers.complete('first', aliceJob.id, { ...aliceJob, outcome: 'cancelled' });
    f.p.workers.complete('second', bobJob.id, { ...bobJob, outcome: 'succeeded', output: { ok: true } });
    assert.equal((await f.p.runs.wait(f.user.id, aliceRun.id)).error?.code, 'credential_revoked');
    assert.equal((await f.p.runs.wait(bob.id, bobRun.id)).status, 'succeeded');
    assert.throws(() => f.p.runs.events(f.user.id, bobRun.id), { code: 'not_found' });
  } finally { await f.p.close(); }
});

test('cancellation retains Run ownership until a started worker acknowledges cleanup', async () => {
  const f = await fixture(2000);
  try {
    const run = f.start(), job = await f.claim(); f.p.workers.start('first', job.id, job);
    const cancelled = f.p.runs.cancel(f.user.id, run.id);
    assert.equal(f.p.workers.heartbeat('first', job.id, job).cancelled, true);
    assert.equal(f.p.runs.get(f.user.id, run.id).status, 'running');
    assert.throws(() => f.p.runs.create(f.user.id, { instanceId: f.instance.id, sessionId: run.sessionId, input: 'conflict' }), { code: 'session_busy' });
    f.p.workers.complete('first', job.id, { ...job, outcome: 'cancelled' });
    assert.equal((await cancelled).status, 'cancelled');
  } finally { await f.p.close(); }
});

test('Worker artifact upload is fenced to its running lease, never accepts a target owner or Run', async () => {
  const f = await fixture(2000);
  try {
    const app = createWorkerApp(f.p.workers), run = f.start(), job = await f.claim();
    const lease = { fence: job.fence, leaseToken: job.leaseToken };
    const artifact = { name: 'report.txt', mediaType: 'text/plain', contentBase64: Buffer.from('private Worker report').toString('base64') };
    const upload = (body: unknown, token = tokenA) => app.request(`/${job.id}/artifacts`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await upload({ ...lease, artifact })).status, 409, 'claim without start does not allow artifacts');
    f.p.workers.start('first', job.id, lease);
    assert.equal((await upload({ ...lease, artifact, ownerId: 'forged', runId: 'forged' })).status, 400);
    assert.equal((await upload({ ...lease, artifact }, tokenB)).status, 409);
    assert.equal((await upload({ ...lease, fence: lease.fence + 1, artifact })).status, 409);
    const saved = await upload({ ...lease, artifact }); assert.equal(saved.status, 201);
    const item = await saved.json(); assert.equal(item.source.turnId, run.id); assert.equal(item.source.producingActionId, `worker:${job.id}`);
    const pending = f.p.workers.saveArtifact('first', job.id, { ...lease, artifact });
    const cancelled = f.p.runs.cancel(f.user.id, run.id);
    await assert.rejects(pending, 'cancellation during native async creation must recheck the lease');
    assert.equal((await upload({ ...lease, artifact })).status, 409);
    assert.equal((await f.p.artifacts.list(f.user.id, run.id)).length, 1);
    f.p.workers.complete('first', job.id, { ...lease, outcome: 'cancelled' }); await cancelled;
    assert.equal((await upload({ ...lease, artifact })).status, 409);
  } finally { await f.p.close(); }
});

test('worker HTTP authentication is independent of user tokens and never accepts caller-supplied scope or time', async () => {
  const f = await fixture();
  try {
    const app = createWorkerApp(f.p.workers), run = f.start();
    const call = (path: string, token = tokenA, body: unknown = {}) => app.request(path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const session = f.p.identity.createSession(f.user.id).token;
    assert.equal((await call('/claim', session)).status, 401);
    assert.equal((await call('/claim', tokenA, { ownerId: f.user.id, now: Date.now() + 99999 })).status, 400);
    let response;
    for (let n = 0; n < 100; n++) { response = await call('/claim'); const body = await response.json(); if (body.job) { response = body; break; } await delay(5); }
    const job = (response as { job: { id: string; fence: number; leaseToken: string } }).job;
    assert.ok(job);
    assert.equal((await call(`/${job.id}/start`, tokenB, { fence: job.fence, leaseToken: job.leaseToken })).status, 409);
    assert.equal((await call(`/${job.id}/start`, tokenA, { fence: job.fence, leaseToken: job.leaseToken })).status, 200);
    assert.equal((await call(`/${job.id}/complete`, tokenA, { fence: job.fence, leaseToken: job.leaseToken, outcome: 'succeeded', output: { ok: 'not a boolean' } })).status, 422);
    assert.equal((await f.p.runs.wait(f.user.id, run.id, 1000)).status, 'failed');
  } finally { await f.p.close(); }
});

test('a cancelled but unacknowledged started job ends as uncertain, not as confirmed cancellation', async () => {
  const f = await fixture(150);
  try {
    const run = f.start(), job = await f.claim(); f.p.workers.start('first', job.id, job);
    const done = await f.p.runs.cancel(f.user.id, run.id);
    assert.equal(done.status, 'failed'); assert.equal(done.error?.code, 'worker_execution_uncertain');
    assert.equal((f.p.db.prepare('SELECT status FROM worker_jobs WHERE id = ?').get(job.id) as { status: string }).status, 'uncertain');
    assert.throws(() => f.p.workers.complete('first', job.id, { ...job, outcome: 'cancelled' }), { code: 'worker_lease_conflict' });
  } finally { await f.p.close(); }
});

test('shutdown refuses new user work while still accepting the trusted Workers cleanup acknowledgement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-worker-shutdown-')), databasePath = join(root, 'db.sqlite'), f = await fixture(1000, databasePath);
  try {
    const run = f.start(), job = await f.claim(); f.p.workers.start('first', job.id, job);
    const app = createApp(f.p), closing = f.p.close(); await delay(5);
    assert.equal((await app.request('/health')).status, 503);
    const headers = { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' }, body = JSON.stringify({ fence: job.fence, leaseToken: job.leaseToken });
    const heartbeat = await app.request(`/internal/workers/${job.id}/heartbeat`, { method: 'POST', headers, body });
    assert.equal(heartbeat.status, 200); assert.equal((await heartbeat.json()).cancelled, true);
    assert.equal((await app.request(`/internal/workers/${job.id}/complete`, { method: 'POST', headers, body: JSON.stringify({ fence: job.fence, leaseToken: job.leaseToken, outcome: 'cancelled' }) })).status, 204);
    await closing;
    const reopened = createPlatform({ databasePath, publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3) });
    try { assert.equal(reopened.runs.get(f.user.id, run.id).status, 'interrupted'); }
    finally { await reopened.close(); }
  } finally { await f.p.close(); await rm(root, { recursive: true, force: true }); }
});

for (const started of [false, true]) test(`a real server crash never replays ${started ? 'started' : 'unstarted'} external work and rejects old leases`, { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-worker-crash-')), databasePath = join(root, 'db.sqlite');
  const options = { databasePath, publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3),
    workers: { actions: [{ id: 'inspect', description: 'Inspect', sideEffects: 'read' as const, inputSchema: { type: 'object' }, outputSchema: { type: 'object' } }], workers: [{ id: 'first', token: tokenA, actions: ['inspect'], capacity: 1 }] } };
  const script = `
    import { createPlatform } from './apps/server/src/platform.ts';
    let p;
    p = createPlatform({...JSON.parse(process.argv[1]), masterKey:new Uint8Array(32).fill(3), executor:{async execute(request){await p.workers.dispatch(request.sessionId,'external','inspect',{});return {text:'ok',messages:[]}}}});
    const user=await p.identity.createUser('crash','worker-crash-test-password');
    const a=p.agents.create(user.id,{name:'crash',description:'',definition:{instructions:'inspect',inputSchema:{type:'string'},resources:[],capabilities:[]}});p.agents.publish(user.id,a.id,'private');
    const c=p.connections.create(user.id,{name:'model',protocol:'openai-chat',model:'fixture',baseURL:'https://example.com',apiKey:'synthetic-worker-crash-key',capabilities:[]});
    const i=p.instances.create(user.id,{name:'default',agentId:a.id,connectionId:c.id});
    const run=p.runs.create(user.id,{instanceId:i.id,input:'inspect'});await new Promise(resolve=>setImmediate(resolve));
    const job=p.workers.claim('first');if(process.argv[2]==='true')p.workers.start('first',job.id,job);
    console.log(JSON.stringify({userId:user.id,runId:run.id,sessionId:run.sessionId,instanceId:i.id,job}));setInterval(()=>{},1000);
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify({ ...options, masterKey: undefined }), String(started)], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  try {
    const [chunk] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }), record = JSON.parse(String(chunk));
    child.kill('SIGKILL'); await exit;
    const p = createPlatform(options);
    try {
      assert.equal(p.runs.get(record.userId, record.runId).status, 'interrupted');
      assert.equal((p.db.prepare('SELECT status FROM worker_jobs WHERE id = ?').get(record.job.id) as { status: string }).status, started ? 'uncertain' : 'cancelled');
      assert.throws(() => p.workers.start('first', record.job.id, record.job), { code: 'worker_lease_conflict' });
      assert.equal(p.workers.claim('first'), null);
      assert.equal(!!p.db.prepare('SELECT key FROM platform_metadata WHERE key = ?').get('worker-quarantine:first'), started);
      assert.throws(() => p.runs.create(record.userId, { instanceId: record.instanceId, sessionId: record.sessionId, input: 'retry' }), { code: 'session_interrupted' });
      p.sessions.delete(record.userId, record.sessionId);
      assert.equal(!!p.db.prepare('SELECT key FROM platform_metadata WHERE key = ?').get('worker-quarantine:first'), started);
    } finally { await p.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit; }
    await rm(root, { recursive: true, force: true });
  }
});
