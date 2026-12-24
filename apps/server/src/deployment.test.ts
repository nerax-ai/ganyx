import { chineseSamples } from './locales/zh-CN.samples';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { createPlatform } from './platform';
import { createApp } from './app';

test('independent v2 backup migration preserves credentials, ACL, runs, artifacts and workspace; a failed migration rolls back', { timeout: 15_000 }, async (t) => {
  const upstream = createServer((req, res) => { void (async () => {
    assert.equal(req.headers.authorization, 'Bearer synthetic-backup-model-key');
    let raw = ''; for await (const part of req) raw += part;
    const body = JSON.parse(raw), result = body.messages.some((message: { role: string }) => message.role === 'tool');
    const delta = result ? { content: 'backup proof complete' } : { tool_calls: [{ index: 0, id: 'save-backup-proof', type: 'function', function: {
      name: 'save_artifact', arguments: JSON.stringify({ name: 'proof.md', mediaType: 'text/markdown', content: '# Restore proof' }),
    } }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'backup', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ id: 'backup', model: 'fixture', choices: [{ delta: {}, finish_reason: result ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
  })().catch(error => res.destroy(error)); }).listen(0, '127.0.0.1');
  await once(upstream, 'listening'); const address = upstream.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-deployment-'));
  const live = join(root, 'live'), backup = join(root, 'backup'), restored = join(root, 'restored'), failed = join(root, 'failed');
  const keyFile = join(root, 'offline.key');
  await writeFile(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 });
  const key = await readFile(keyFile);
  await mkdir(live, { mode: 0o700 });
  const options = (directory: string) => ({ databasePath: join(directory, 'ganyx.sqlite'), workspaceRoot: join(directory, 'workspaces'),
    masterKey: key, publicOrigin: 'http://localhost', network: { allowedPrivateOrigins: [origin] } });
  let platform: ReturnType<typeof createPlatform> | undefined;
  try {
    platform = createPlatform(options(live));
    const alice = await platform.identity.createUser('backup-alice', 'backup-test-password-123');
    const bob = await platform.identity.createUser('backup-bob', 'backup-test-password-123');
    const authToken = platform.identity.createSession(alice.id).token;
    const extension = platform.extensions.list().find(value => value.pluginId === '@ganyx-artifacts/storage'); assert.ok(extension);
    const resource = await platform.resources.create(alice.id, { name: 'backup-artifacts', spec: { kind: 'extension', pluginId: extension.pluginId,
      version: extension.version, contributions: [{ use: `${extension.pluginId}/save_artifact` }] } });
    await platform.resources.publish(alice.id, resource.id, 'private');
    const agent = platform.agents.create(alice.id, { name: 'backup-proof', description: '', definition: { instructions: 'Save the report.', inputSchema: { type: 'string' },
      capabilities: ['tools'], resources: [{ id: resource.id, revision: 1 }] } });
    platform.agents.publish(alice.id, agent.id, 'private');
    const connection = platform.connections.create(alice.id, { name: 'backup-model', protocol: 'openai-chat', baseURL: origin + '/v1',
      model: 'fixture', apiKey: 'synthetic-backup-model-key', capabilities: ['tools'] });
    const instance = platform.instances.create(alice.id, { name: 'backup-instance', agentId: agent.id, connectionId: connection.id });
    const run = platform.runs.create(alice.id, { instanceId: instance.id, input: 'save', approvalMode: 'interactive', timeoutMs: 5000 });
    let pending;
    for (let count = 0; count < 300 && !pending; count++) { pending = platform.runs.get(alice.id, run.id).interaction; if (!pending) await delay(5); }
    assert.ok(pending); assert.equal(pending.kind, 'approval');
    await platform.runs.answerInteraction(alice.id, run.id, { requestId: pending.requestId, response: 'yes' });
    assert.equal((await platform.runs.wait(alice.id, run.id, 6000)).status, 'succeeded');
    const artifacts = await platform.artifacts.list(alice.id, run.id); assert.equal(artifacts.length, 1);
    await mkdir(join(live, 'workspaces'), { recursive: true, mode: 0o700 });
    await writeFile(join(live, 'workspaces', 'operator-state.txt'), 'private workspace proof', { mode: 0o600 });
    await platform.close(); platform = undefined;

    // Reconstruct the supported pre-accounting v2 layout while retaining real app-generated encrypted rows.
    // The fixture is not a released binary. Add a substantial Unicode event history before taking the snapshot.
    const legacy = new Database(join(live, 'ganyx.sqlite'), { fileMustExist: true });
    const summarySql = 'SELECT max(sequence) AS sequence, sum(length(CAST(data AS BLOB))) AS bytes FROM run_events WHERE run_id=?';
    let expected: unknown;
    try {
      legacy.transaction(() => {
        legacy.exec('DROP TABLE platform_model_bindings; DROP TABLE platform_model_grants; DROP TABLE administration_audit; ALTER TABLE users DROP COLUMN role; ALTER TABLE users DROP COLUMN enabled; ALTER TABLE applications DROP COLUMN enabled;');
        legacy.exec('DROP TRIGGER count_run_event; DROP TRIGGER uncount_run_event; DROP TABLE run_event_totals; DROP TABLE deleted_run_keys; PRAGMA user_version = 2');
        const append = legacy.prepare('INSERT INTO run_events VALUES (?, ?, ?, ?, ?)');
        const start = Number(legacy.prepare('SELECT max(sequence) FROM run_events WHERE run_id=?').pluck().get(run.id));
        const event = JSON.stringify({ text: chineseSamples.restore });
        for (let n = 1; n <= 100_000; n++) append.run(run.id, start + n, 'text_delta', event, Date.now());
      })();
      expected = legacy.prepare(summarySql).get(run.id);
    } finally { legacy.close(); }

    // This is the documented offline procedure: stop all writers, copy the whole directory, restore into a new path.
    await cp(live, backup, { recursive: true, errorOnExist: true, force: false });
    const copyStarted = performance.now();
    await cp(backup, restored, { recursive: true, errorOnExist: true, force: false });
    t.diagnostic(`independent restore copy: ${Math.round(performance.now() - copyStarted)} ms`);
    // Force a migration error after its first DDL step. SQLite must roll back the whole v2 → v3 transaction.
    await cp(backup, failed, { recursive: true, errorOnExist: true, force: false });
    const collision = new Database(join(failed, 'ganyx.sqlite'), { fileMustExist: true });
    try { collision.exec('CREATE TABLE run_event_totals (fixture INTEGER)'); } finally { collision.close(); }
    assert.throws(() => createPlatform(options(failed)), /run_event_totals already exists/);
    const failedDb = new Database(join(failed, 'ganyx.sqlite'), { readonly: true, fileMustExist: true });
    try {
      assert.equal(failedDb.pragma('user_version', { simple: true }), 2);
      assert.equal(failedDb.prepare("SELECT 1 FROM sqlite_master WHERE name='deleted_run_keys'").get(), undefined);
      assert.deepEqual(failedDb.prepare(summarySql).get(run.id), expected);
    } finally { failedDb.close(); }
    await rm(live, { recursive: true, force: true });
    assert.equal(await readFile(join(restored, 'workspaces', 'operator-state.txt'), 'utf8'), 'private workspace proof');
    assert.throws(() => createPlatform({ ...options(restored), masterKey: randomBytes(32) }), /invalid_master_key/);
    const beforeUpgrade = new Database(join(restored, 'ganyx.sqlite'), { readonly: true, fileMustExist: true });
    try {
      assert.equal(beforeUpgrade.pragma('user_version', { simple: true }), 2, 'the wrong key must not migrate the database');
      assert.deepEqual(beforeUpgrade.prepare(summarySql).get(run.id), expected);
    } finally { beforeUpgrade.close(); }
    const upgradeStarted = performance.now();
    platform = createPlatform({ ...options(restored), masterKey: await readFile(keyFile) });
    t.diagnostic(`v2 → v3, 100,000 additional events: ${Math.round(performance.now() - upgradeStarted)} ms`);
    assert.equal(platform.db.pragma('user_version', { simple: true }), 5);
    assert.deepEqual(platform.db.prepare('SELECT sequence, bytes FROM run_event_totals WHERE run_id=?').get(run.id), expected);
    const offlineCopy = new Database(join(backup, 'ganyx.sqlite'), { readonly: true, fileMustExist: true });
    try {
      assert.equal(offlineCopy.pragma('user_version', { simple: true }), 2, 'the pre-upgrade rollback copy must remain untouched');
      assert.deepEqual(offlineCopy.prepare(summarySql).get(run.id), expected);
    } finally { offlineCopy.close(); }
    assert.equal(platform.db.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(platform.db.pragma('foreign_key_check'), []);
    assert.deepEqual(await platform.identity.authenticate('backup-alice', 'backup-test-password-123'), alice);
    assert.equal(platform.identity.resolveSession(authToken)?.id, alice.id);
    assert.equal(platform.runs.get(alice.id, run.id).text, 'backup proof complete');
    assert.ok(platform.runs.events(alice.id, run.id).some(value => value.type === 'artifact_created'));
    const artifact = await platform.artifacts.get(alice.id, run.id, artifacts[0]!.artifactId);
    assert.equal(Buffer.from(artifact.contentBase64, 'base64').toString(), '# Restore proof');
    await assert.rejects(platform.artifacts.get(bob.id, run.id, artifacts[0]!.artifactId), { code: 'not_found' });
    assert.throws(() => platform!.connections.get(bob.id, connection.id), { code: 'not_found' });
    const app = createApp(platform);
    assert.equal((await app.request('/health')).status, 200);
    // A fresh local model-protocol request proves the restored encrypted connection can still be used.
    const next = platform.runs.create(alice.id, { instanceId: instance.id, input: 'save again', approvalMode: 'deny', timeoutMs: 5000 });
    const done = await platform.runs.wait(alice.id, next.id, 6000);
    assert.equal(done.status, 'succeeded');
    assert.deepEqual(await platform.artifacts.list(alice.id, next.id), [], 'restore must not weaken approval policy');
    assert.ok(!JSON.stringify(platform.connections.get(alice.id, connection.id)).includes('synthetic-backup-model-key'));
  } finally {
    await platform?.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('unsupported upgrade refuses the copied database without deleting identities; rollback uses a separate complete snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-upgrade-')), original = join(root, 'original'), candidate = join(root, 'candidate'), rollback = join(root, 'rollback');
  const masterKey = randomBytes(32);
  const options = (directory: string) => ({ databasePath: join(directory, 'ganyx.sqlite'), workspaceRoot: join(directory, 'workspaces'), masterKey, publicOrigin: 'http://localhost' });
  await mkdir(original, { mode: 0o700 });
  let platform: ReturnType<typeof createPlatform> | undefined;
  try {
    platform = createPlatform(options(original));
    const user = await platform.identity.createUser('upgrade-proof', 'upgrade-test-password-123');
    await platform.close(); platform = undefined;
    await cp(original, candidate, { recursive: true, errorOnExist: true, force: false });
    const db = new Database(join(candidate, 'ganyx.sqlite'));
    try { db.pragma('user_version = 999'); } finally { db.close(); }
    assert.throws(() => createPlatform(options(candidate)), /unsupported_database_version/);
    const inspect = new Database(join(candidate, 'ganyx.sqlite'), { readonly: true, fileMustExist: true });
    try {
      assert.equal(inspect.pragma('user_version', { simple: true }), 999);
      assert.deepEqual(inspect.prepare('SELECT u.id, u.username, s.id AS spaceId FROM users u JOIN spaces s ON s.owner_id = u.id').get(), user);
    } finally { inspect.close(); }
    await cp(original, rollback, { recursive: true, errorOnExist: true, force: false });
    platform = createPlatform(options(rollback));
    assert.deepEqual(await platform.identity.authenticate('upgrade-proof', 'upgrade-test-password-123'), user);
    assert.equal(platform.db.pragma('integrity_check', { simple: true }), 'ok');
  } finally { await platform?.close(); await rm(root, { recursive: true, force: true }); }
});
