import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPlatform } from './platform';
import type { RunExecutor } from './execution';

const artifact = (text = 'private report', name = 'report.txt', mediaType = 'text/plain') => ({ name, mediaType, contentBase64: Buffer.from(text).toString('base64') });
const masterKey = new Uint8Array(32).fill(17);

async function fixture(executor: RunExecutor, databasePath = ':memory:') {
  const p = createPlatform({ databasePath, masterKey, publicOrigin: 'http://localhost', executor });
  const alice = await p.identity.createUser('artifact-alice', 'artifact-test-password'), bob = await p.identity.createUser('artifact-bob', 'artifact-test-password');
  const agent = p.agents.create(alice.id, { name: 'reports', description: '', definition: { instructions: 'Answer.', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
  p.agents.publish(alice.id, agent.id, 'public');
  const instance = (owner: string) => {
    const connection = p.connections.create(owner, { name: 'model', protocol: 'openai-chat', baseURL: 'https://example.com/v1', model: 'fixture', apiKey: `synthetic-secret-${owner}`, capabilities: [] });
    return p.instances.create(owner, { agentId: agent.id, connectionId: connection.id, name: 'default' });
  };
  return { p, alice, bob, agent, instances: [instance(alice.id), instance(bob.id)] };
}

test('native artifacts are immutable Run-owned snapshots, persist on restart, and follow session deletion only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-artifacts-')), database = join(root, 'platform.db');
  let fx!: Awaited<ReturnType<typeof fixture>>;
  try {
    fx = await fixture({ async execute(request) {
      await fx.p.artifacts.create(request.sessionId, artifact(`${request.ownerId} report`), 'fixture');
      return { text: 'saved', messages: [] };
    } }, database);
    const { p, alice, bob, instances } = fx;
    const runs = instances.map((instance, index) => p.runs.create([alice, bob][index]!.id, { instanceId: instance.id, input: 'report' }));
    for (let index = 0; index < runs.length; index++) assert.equal((await p.runs.wait([alice, bob][index]!.id, runs[index]!.id)).status, 'succeeded');
    const run = runs[0]!, other = runs[1]!, [item] = await p.artifacts.list(alice.id, run.id);
    assert.ok(item); assert.equal(item.source.turnId, run.id); assert.equal(item.projectId, instances[0]!.id); assert.equal(item.sessionId, run.sessionId);
    assert.equal(item.trust, 'untrusted'); assert.equal(item.size, Buffer.byteLength(`${alice.id} report`));
    assert.equal(Buffer.from((await p.artifacts.get(alice.id, run.id, item.artifactId)).contentBase64, 'base64').toString(), `${alice.id} report`);
    await assert.rejects(p.artifacts.list(bob.id, run.id), { code: 'not_found' });
    await assert.rejects(p.artifacts.get(bob.id, other.id, item.artifactId), { code: 'not_found' });
    await assert.rejects(p.artifacts.create(run.sessionId, artifact(), 'fixture'), { code: 'run_not_active' });
    await p.close();
    const restored = createPlatform({ databasePath: database, masterKey, publicOrigin: 'http://localhost' });
    try {
      assert.deepEqual(await restored.artifacts.list(alice.id, run.id), [item]);
      await assert.rejects(restored.artifacts.delete(bob.id, run.id, item.artifactId), { code: 'not_found' });
      restored.sessions.delete(alice.id, run.sessionId);
      assert.equal(restored.db.prepare('SELECT * FROM run_artifact_stores WHERE run_id = ?').get(run.id), undefined);
      assert.equal((await restored.artifacts.list(bob.id, other.id)).length, 1);
      await assert.rejects(restored.artifacts.get(alice.id, run.id, item.artifactId), { code: 'not_found' });
    } finally { await restored.close(); }
  } finally { if (fx) await fx.p.close(); await rm(root, { recursive: true, force: true }); }
});

test('artifact admission rejects forged scope, secrets, invalid bytes/names/types, and bounded storage overflow', async () => {
  let fx!: Awaited<ReturnType<typeof fixture>>;
  fx = await fixture({ async execute(request) {
    const create = (value: unknown) => fx.p.artifacts.create(request.sessionId, value, 'fixture');
    for (const bad of [
      { ...artifact(), ownerId: fx.bob.id }, artifact('x', '../escape.txt'), artifact('x', 'bad\r\n.txt'), artifact('x', 'safe.txt', 'text/html\r\nx: y'),
      { ...artifact(), contentBase64: 'not base64' }, { ...artifact(), contentBase64: 'Zh==' }, artifact('x'.repeat(2 * 1024 * 1024 + 1)),
      artifact(`synthetic-secret-${request.ownerId}`), artifact(`synthetic-secret-${request.ownerId}`, 'safe.png', 'image/png'),
    ]) await assert.rejects(create(bad));
    assert.deepEqual(await fx.p.artifacts.list(request.ownerId, request.runId), []);
    const saved = await create(artifact('<script>alert(document.cookie)</script><p>report</p>', 'report.html', 'text/html'));
    const preview = await fx.p.artifacts.preview(request.ownerId, request.runId, saved.artifactId);
    assert.equal(preview.sandbox.allowScripts, false); assert.equal(preview.sandbox.allowSameOrigin, false); assert.match(preview.csp, /sandbox/);
    for (let n = 1; n < 16; n++) await create(artifact(`report ${n}`));
    await assert.rejects(create(artifact()), { code: 'artifact_limit' });
    await fx.p.artifacts.delete(request.ownerId, request.runId, saved.artifactId);
    await assert.rejects(fx.p.artifacts.get(request.ownerId, request.runId, saved.artifactId), { code: 'not_found' });
    return { text: 'bounded', messages: [] };
  } });
  try {
    const run = fx.p.runs.create(fx.alice.id, { instanceId: fx.instances[0]!.id, input: 'report' });
    assert.equal((await fx.p.runs.wait(fx.alice.id, run.id)).status, 'succeeded', JSON.stringify(fx.p.runs.get(fx.alice.id, run.id)));
    assert.equal((await fx.p.artifacts.list(fx.alice.id, run.id)).length, 15);
  } finally { await fx.p.close(); }
});

test('artifact CAS rechecks active execution after asynchronous native work and enforces decoded-byte quota', { timeout: 5000 }, async () => {
  let fx!: Awaited<ReturnType<typeof fixture>>, done!: () => void;
  const work = new Promise<void>(resolve => { done = resolve; });
  fx = await fixture({ async execute(request) {
    try {
      const pending = fx.p.artifacts.create(request.sessionId, artifact(), 'fixture');
      // Cancellation before the native queue reaches CAS must not persist an artifact.
      void fx.p.runs.cancel(request.ownerId, request.runId);
      await assert.rejects(pending);
      return { text: 'cancelled', messages: [] };
    } finally { done(); }
  } });
  try {
    const run = fx.p.runs.create(fx.alice.id, { instanceId: fx.instances[0]!.id, input: 'report' });
    await work; assert.equal((await fx.p.runs.wait(fx.alice.id, run.id)).status, 'cancelled');
    assert.deepEqual(await fx.p.artifacts.list(fx.alice.id, run.id), []);
  } finally { await fx.p.close(); }
  fx = await fixture({ async execute(request) {
    const chunk = artifact('x'.repeat(2 * 1024 * 1024));
    for (let n = 0; n < 4; n++) await fx.p.artifacts.create(request.sessionId, chunk, 'fixture');
    await assert.rejects(fx.p.artifacts.create(request.sessionId, chunk, 'fixture'), { code: 'artifact_limit' });
    return { text: 'quota', messages: [] };
  } });
  try {
    const run = fx.p.runs.create(fx.alice.id, { instanceId: fx.instances[0]!.id, input: 'report' });
    assert.equal((await fx.p.runs.wait(fx.alice.id, run.id)).status, 'succeeded');
    assert.equal((await fx.p.artifacts.list(fx.alice.id, run.id)).length, 4);
  } finally { await fx.p.close(); }
});

test('concurrent native artifact saves retain every bounded child result without overwriting a snapshot', async () => {
  let fx!: Awaited<ReturnType<typeof fixture>>;
  fx = await fixture({ async execute(request) {
    await Promise.all(Array.from({ length: 4 }, (_, index) => fx.p.artifacts.create(request.sessionId, artifact(`report ${index}`), 'fixture')));
    return { text: 'saved all', messages: [] };
  } });
  try {
    const run = fx.p.runs.create(fx.alice.id, { instanceId: fx.instances[0]!.id, input: 'parallel' });
    assert.equal((await fx.p.runs.wait(fx.alice.id, run.id)).status, 'succeeded');
    const items = await fx.p.artifacts.list(fx.alice.id, run.id);
    assert.equal(items.length, 4); assert.equal(new Set(items.map(item => item.artifactId)).size, 4);
  } finally { await fx.p.close(); }
});

test('personal artifact quota accounts for all Runs atomically, excludes other users, and is reclaimed by deletion', { timeout: 30_000 }, async () => {
  let fx!: Awaited<ReturnType<typeof fixture>>;
  const chunk = artifact('x'.repeat(2 * 1024 * 1024));
  fx = await fixture({ async execute(request) {
    if (request.input === 'over-limit') await assert.rejects(fx.p.artifacts.create(request.sessionId, chunk, 'fixture'), { code: 'artifact_limit' });
    else for (let n = 0; n < (request.input === 'one' ? 1 : 4); n++) await fx.p.artifacts.create(request.sessionId, chunk, 'fixture');
    return { text: 'quota checked', messages: [], usage: { inputTokens: 1, outputTokens: 1 } };
  } });
  try {
    const execute = async (index: number, input: string) => {
      const user = [fx.alice, fx.bob][index]!, run = fx.p.runs.create(user.id, { instanceId: fx.instances[index]!.id, input });
      assert.equal((await fx.p.runs.wait(user.id, run.id)).status, 'succeeded'); return run;
    };
    let first;
    for (let n = 0; n < 16; n++) { const run = await execute(0, 'fill'); first ??= run; }
    await execute(0, 'over-limit');
    await execute(1, 'one');
    const [item] = await fx.p.artifacts.list(fx.alice.id, first!.id); assert.ok(item);
    await fx.p.artifacts.delete(fx.alice.id, first!.id, item.artifactId);
    await execute(0, 'one'); await execute(0, 'over-limit');
  } finally { await fx.p.close(); }
});
