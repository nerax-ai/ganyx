import { chineseSamples } from './locales/zh-CN.samples';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPlatform } from './platform';
import type { RunExecutor } from './execution';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const setup = async (executor: RunExecutor, limits = {}) => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), executor, limits });
  const author = await p.identity.createUser('author', 'lifecycle-test-password');
  const user = await p.identity.createUser('caller', 'lifecycle-test-password');
  const agent = p.agents.create(author.id, { name: 'service', description: '', definition: { instructions: 'answer', inputSchema: { type: 'string' }, resources: [], capabilities: [] } });
  p.agents.publish(author.id, agent.id, 'public');
  const connection = p.connections.create(user.id, { name: 'model', model: 'model', protocol: 'openai-chat', baseURL: 'https://example.com/v1', apiKey: 'synthetic-lifecycle-key', capabilities: [] });
  const instance = p.instances.create(user.id, { name: 'default', agentId: agent.id, connectionId: connection.id, isDefault: true });
  return { p, author, user, agent, instance, connection };
};
const pending: RunExecutor = { execute(request) { return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })); } };

test('cancellation retains Session and concurrency ownership until executor cleanup has completed', async () => {
  let release!: () => void, abortSeen!: () => void;
  const aborted = new Promise<void>(resolve => { abortSeen = resolve; });
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  const { p, user, instance } = await setup({ async execute(request) {
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => { abortSeen(); resolve(); }, { once: true }));
    await cleanup;
    throw request.signal.reason;
  } }, { maxConcurrentPerUser: 1 });
  try {
    const run = p.runs.create(user.id, { instanceId: instance.id, input: 'wait' });
    await new Promise(resolve => setImmediate(resolve));
    const cancelled = p.runs.cancel(user.id, run.id);
    await aborted;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.runs.get(user.id, run.id).status, 'running', 'terminal status must not precede owned process/effect cleanup');
    assert.throws(() => p.runs.create(user.id, { instanceId: instance.id, input: 'new' }), { code: 'concurrency_exceeded' });
    assert.throws(() => p.sessions.delete(user.id, run.sessionId), { code: 'session_busy' });
    release();
    assert.equal((await cancelled).status, 'cancelled');
    p.sessions.delete(user.id, run.sessionId);
  } finally { release(); await p.close(); }
});

test('concurrency and token reservation reject before model execution; timeout, deletion and publication remain explicit', async () => {
  const { p, user, instance } = await setup(pending, { maxConcurrentPerUser: 1, dailyTokens: 512 });
  try {
    const first = p.runs.create(user.id, { instanceId: instance.id, input: 'one', maxTotalTokens: 256, timeoutMs: 100 });
    assert.throws(() => p.runs.create(user.id, { instanceId: instance.id, input: 'parallel', maxTotalTokens: 256 }), { code: 'concurrency_exceeded' });
    assert.throws(() => p.sessions.delete(user.id, first.sessionId), { code: 'session_busy' });
    assert.equal(p.sessions.page(user.id).items.length, 1, 'rejected admission must roll back its new Session');
    const failed = await p.runs.wait(user.id, first.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error?.code, 'timeout');
    const second = p.runs.create(user.id, { instanceId: instance.id, input: 'second', maxTotalTokens: 256 });
    await new Promise(resolve => setImmediate(resolve));
    await p.runs.cancel(user.id, second.id);
    assert.throws(() => p.runs.create(user.id, { instanceId: instance.id, input: 'over budget', maxTotalTokens: 256 }), { code: 'budget_exceeded' });
    const budget = p.db.prepare('SELECT consumed, reserved FROM usage_budgets WHERE owner_id = ?').get(user.id);
    assert.deepEqual(budget, { consumed: 512, reserved: 0 });
  } finally { await p.close(); }
});

test('revoking access or the initiating application token cancels only related active Runs', async () => {
  const { p, author, user, agent, instance } = await setup(pending);
  try {
    const app = p.tokens.create(user.id, { name: 'app', agentIds: [agent.id], scopes: ['runs:write', 'runs:read'] });
    const one = p.runs.create(user.id, { instanceId: instance.id, input: 'token' }, undefined, app.item.id);
    const two = p.runs.create(user.id, { instanceId: instance.id, input: 'browser' });
    await new Promise(resolve => setImmediate(resolve));
    p.tokens.revoke(user.id, app.item.id);
    assert.equal((await p.runs.wait(user.id, one.id)).error?.code, 'token_revoked');
    assert.equal(p.runs.get(user.id, two.id).status, 'running');
    p.agents.publish(author.id, agent.id, 'private');
    assert.equal((await p.runs.wait(user.id, two.id)).error?.code, 'access_revoked');
    assert.throws(() => p.runs.create(user.id, { instanceId: instance.id, input: 'revoked' }), { code: 'not_found' });
  } finally { await p.close(); }
});

test('keyset pages include every Run and Session without overlap, including equal timestamps', async () => {
  const { p, user, instance } = await setup({ async execute() { return { text: 'answer', messages: [], usage: { inputTokens: 2, outputTokens: 1 } }; } });
  try {
    for (let i = 0; i < 5; i++) await p.runs.wait(user.id, p.runs.create(user.id, { instanceId: instance.id, input: String(i) }).id);
    p.db.prepare('UPDATE runs SET created_at = 1, snapshot = json_set(snapshot, \'$.createdAt\', 1)').run();
    p.db.prepare('UPDATE sessions SET created_at = 1').run();
    for (const source of [p.runs, p.sessions]) {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = source.page(user.id, { limit: 2, cursor });
        for (const item of page.items) { assert.ok(!seen.has(item.id)); seen.add(item.id); }
        cursor = page.nextCursor;
      } while (cursor);
      assert.equal(seen.size, 5);
      assert.throws(() => source.page(user.id, { cursor: 'malformed' }), { code: 'invalid_cursor' });
    }
  } finally { await p.close(); }
});

test('after a real process crash, active Runs become interrupted and cannot transparently resume history', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-crash-'));
  const databasePath = join(root, 'db.sqlite');
  const script = `
    import { createPlatform } from './apps/server/src/platform.ts';
    const p = createPlatform({databasePath: process.argv[1], publicOrigin:'http://localhost',masterKey:new Uint8Array(32).fill(3),executor:{execute(request){request.setInteraction({kind:'approval',prompt:'Approve write?',allowedResponses:['yes','no'],async answer(){return true}});return new Promise(()=>{})}}});
    const user = await p.identity.createUser('crash-user','crash-test-password');
    const agent=p.agents.create(user.id,{name:'crash',description:'',definition:{instructions:'answer',inputSchema:{type:'string'},resources:[],capabilities:[]}});
    p.agents.publish(user.id,agent.id,'private');
    const c=p.connections.create(user.id,{name:'model',model:'model',protocol:'openai-chat',baseURL:'https://example.com',apiKey:'synthetic-crash-key',capabilities:[]});
    const i=p.instances.create(user.id,{name:'default',agentId:agent.id,connectionId:c.id,isDefault:true});
    const run=p.runs.create(user.id,{instanceId:i.id,input:'hello',approvalMode:'interactive'});
    setImmediate(()=>console.log(JSON.stringify({userId:user.id,runId:run.id,instanceId:i.id,sessionId:run.sessionId,interaction:p.runs.get(user.id,run.id).interaction})));
    setInterval(()=>{},1000);
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, databasePath], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  try {
    const [chunk] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
    const record = JSON.parse(String(chunk));
    assert.equal(record.interaction.kind, 'approval');
    child.kill('SIGKILL');
    await exit;
    const p = createPlatform({ databasePath, publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), executor: pending });
    try {
      assert.equal(p.runs.get(record.userId, record.runId).status, 'interrupted');
      assert.equal(p.runs.get(record.userId, record.runId).interaction, undefined);
      await assert.rejects(p.runs.answerInteraction(record.userId, record.runId, { requestId: record.interaction.requestId, response: 'yes' }), { code: 'interaction_stale' });
      assert.ok(p.runs.events(record.userId, record.runId).some(event => event.type === 'interrupted'));
      assert.throws(() => p.runs.create(record.userId, { instanceId: record.instanceId, sessionId: record.sessionId, input: 'continue' }), { code: 'session_interrupted' });
      const budget = p.db.prepare('SELECT reserved FROM usage_budgets WHERE owner_id = ?').get(record.userId);
      assert.deepEqual(budget, { reserved: 0 });
    } finally { await p.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit; }
    await rm(root, { recursive: true, force: true });
  }
});

test('event limit still admits exactly one failed terminal event and keeps UTF-8 byte accounting exact', async () => {
  const { p, user, instance } = await setup({ async execute(request, emit) {
    for (let i = 0; i < 4100 && !request.signal.aborted; i++) emit({ type: 'progress', message: chineseSamples.progress });
    request.signal.throwIfAborted();
    throw new Error('expected event cap');
  } });
  try {
    const run = p.runs.create(user.id, { instanceId: instance.id, input: 'event cap' });
    const done = await p.runs.wait(user.id, run.id);
    assert.equal(done.error?.code, 'event_limit');
    assert.equal(done.status, 'failed');
    const totals = p.db.prepare('SELECT sequence, bytes FROM run_event_totals WHERE run_id=?').get(run.id);
    assert.deepEqual(totals, p.db.prepare('SELECT max(sequence) AS sequence, sum(length(CAST(data AS BLOB))) AS bytes FROM run_events WHERE run_id=?').get(run.id));
    assert.deepEqual(p.db.prepare("SELECT sequence FROM run_events WHERE run_id=? AND type='failed'").all(run.id), [{ sequence: 4095 }]);
  } finally { await p.close(); }
});

test('long code deltas fit the event ceiling and replay in order before the terminal event', async () => {
  const code = 'const KEY="daily-tasks";localStorage.getItem(KEY);if(e.key==="Enter")add();\n' + 'let item;\n'.repeat(650);
  const { p, user, instance } = await setup({ async execute(request, emit) {
    let index = 0;
    for (const delta of code) {
      request.signal.throwIfAborted();
      emit({ type: 'text_delta', delta, block: index++ < 5006 ? 1 : 2 });
    }
    emit({ type: 'text', content: code });
    return { text: code, messages: [] };
  } });
  try {
    const run = p.runs.create(user.id, { instanceId: instance.id, input: 'generate' });
    const done = await p.runs.wait(user.id, run.id);
    assert.equal(done.status, 'succeeded', done.error?.code);
    assert.equal(done.text, code);
    const events = p.runs.events(user.id, run.id);
    assert.ok(events.length < 500);
    const deltas = events.filter(e => e.type === 'text_delta').map(e => e.data as { delta: string; block: number });
    assert.equal(deltas.map(e => e.delta).join(''), code);
    assert.equal(deltas.filter(e => e.block === 1).map(e => e.delta).join(''), code.slice(0, 5006));
    assert.deepEqual(events.slice(-2).map(e => e.type), ['text', 'succeeded']);
  } finally { await p.close(); }
});
