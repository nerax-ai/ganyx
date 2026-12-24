import { chineseSamples } from './locales/zh-CN.samples';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPlatform } from './platform';
import type { RunExecutor } from './execution';

const definition = { instructions: 'Answer.', inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'], additionalProperties: false }, outputSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false }, capabilities: ['structured-output' as const], resources: [] };
const fixture = async (executor: RunExecutor, apiKey?: string, databasePath = ':memory:') => {
  const p = createPlatform({ databasePath, publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), executor });
  const alice = await p.identity.createUser('alice', 'run-test-password-123');
  const bob = await p.identity.createUser('bob', 'run-test-password-123');
  const agent = p.agents.create(alice.id, { name: 'answer', description: '', definition });
  p.agents.publish(alice.id, agent.id, 'public');
  const instances = [alice, bob].flatMap(owner => {
    const connection = p.connections.create(owner.id, { name: 'model', protocol: 'openai-chat', baseURL: 'https://example.com/v1', model: owner.username, apiKey: apiKey ?? `synthetic-${owner.username}-key`, capabilities: ['structured-output'] });
    return ['one', 'two'].map((name, i) => p.instances.create(owner.id, { agentId: agent.id, name, connectionId: connection.id, isDefault: i === 0 }));
  });
  return { p, alice, bob, agent, instances };
};

test('Run validation and idempotency happen before execution; output is validated, history and events are caller-owned', async () => {
  let calls = 0;
  const { p, alice, bob, agent, instances } = await fixture({ async execute(request, emit) {
    calls++;
    emit({ type: 'text_delta', delta: 'first' });
    emit({ type: 'tool_use', toolCall: { id: 'tool', name: 'inspect', input: { query: 'pods' } } });
    return { text: '{"answer":"done"}', messages: [], usage: { inputTokens: 10, outputTokens: 5 } };
  } });
  try {
    assert.throws(() => p.runs.create(alice.id, { instanceId: instances[0]!.id, input: { bad: true } }), { code: 'invalid_input' });
    assert.equal(calls, 0);
    const run = p.runs.create(alice.id, { agent: agent.id, input: { prompt: 'hello' } }, 'same-intent');
    assert.equal(p.runs.create(alice.id, { input: { prompt: 'hello' }, agent: agent.id }, 'same-intent').id, run.id);
    assert.throws(() => p.runs.create(alice.id, { agent: agent.id, input: { prompt: 'different' } }, 'same-intent'), { code: 'idempotency_conflict' });
    const done = await p.runs.wait(alice.id, run.id);
    assert.equal(done.status, 'succeeded');
    assert.deepEqual(done.output, { answer: 'done' });
    assert.equal(calls, 1);
    assert.equal(p.runs.events(alice.id, run.id).some(event => event.type === 'tool_use'), true);
    assert.throws(() => p.runs.get(bob.id, run.id), { code: 'not_found' });
    assert.throws(() => p.runs.events(bob.id, run.id), { code: 'not_found' });
    const other = p.runs.create(bob.id, { instanceId: instances[2]!.id, input: { prompt: 'mine' } });
    await p.runs.wait(bob.id, other.id);
    assert.equal(p.runs.page(alice.id).items.length, 1);
  } finally { await p.close(); }
});

test('same Session conflicts, independent cancellation, fixed revisions and credential revocation are enforced', async () => {
  const gates = new Map<string, () => void>();
  const { p, alice, instances } = await fixture({ execute(request, emit) {
    emit({ type: 'text_delta', delta: 'first' });
    return new Promise((resolve, reject) => {
      gates.set(request.sessionId, () => resolve({ text: '{"answer":"done"}', messages: [] }));
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    });
  } });
  try {
    const one = p.runs.create(alice.id, { instanceId: instances[0]!.id, input: { prompt: 'one' } });
    const two = p.runs.create(alice.id, { instanceId: instances[1]!.id, input: { prompt: 'two' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.throws(() => p.runs.create(alice.id, { instanceId: instances[0]!.id, sessionId: one.sessionId, input: { prompt: 'conflict' } }), { code: 'session_busy' });
    await p.runs.cancel(alice.id, one.id);
    assert.equal(p.runs.get(alice.id, one.id).status, 'cancelled');
    assert.equal(p.runs.get(alice.id, two.id).status, 'running');
    gates.get(two.sessionId)!();
    assert.equal((await p.runs.wait(alice.id, two.id)).status, 'succeeded');
    const revoked = p.runs.create(alice.id, { instanceId: instances[1]!.id, input: { prompt: 'cancel on key rotation' } });
    await new Promise(resolve => setImmediate(resolve));
    p.connections.update(alice.id, instances[1]!.connectionId, { apiKey: 'synthetic-rotated-key' });
    assert.equal((await p.runs.wait(alice.id, revoked.id)).status, 'cancelled');
  } finally { await p.close(); }
});

test('invalid structured output is a failed Run, not a successful answer', async () => {
  const { p, alice, instances } = await fixture({ async execute() { return { text: '{"wrong":true}', messages: [] }; } });
  try {
    const run = p.runs.create(alice.id, { instanceId: instances[0]!.id, input: { prompt: 'hello' } });
    const done = await p.runs.wait(alice.id, run.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.error?.code, 'invalid_output');
    assert.equal(done.output, undefined);
  } finally { await p.close(); }
});

test('a result rejected during settlement never commits failed-turn messages to Session history', async () => {
  const { p, alice, instances } = await fixture({ async execute() {
    return { text: '{"answer":"done"}', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'uncommitted result' }] }], usage: { inputTokens: -1, outputTokens: 0 } };
  } });
  try {
    const run = p.runs.create(alice.id, { instanceId: instances[0]!.id, input: { prompt: 'hello' } });
    const done = await p.runs.wait(alice.id, run.id);
    assert.equal(done.status, 'failed');
    const row = p.db.prepare<[string], { messages: string }>('SELECT messages FROM sessions WHERE id = ?').get(run.sessionId)!;
    assert.deepEqual(JSON.parse(row.messages), []);
  } finally { await p.close(); }
});

test('secret redaction preserves JSON structure for quoted, escaped and short credentials', async () => {
  for (const key of ['"', '\\', 'a']) {
    const { p, alice, instances } = await fixture({ async execute(request, emit) {
      emit({ type: 'note', content: `echo:${request.connection.apiKey}` });
      return { text: JSON.stringify({ answer: `echo:${request.connection.apiKey}` }), messages: [] };
    } }, key);
    try {
      const run = p.runs.create(alice.id, { instanceId: instances[0]!.id, input: { prompt: key } });
      const done = await p.runs.wait(alice.id, run.id);
      assert.equal(done.status, 'succeeded');
      assert.deepEqual(done.input, { prompt: '[REDACTED]' });
      assert.deepEqual(done.output, { answer: 'echo:[REDACTED]' });
      assert.equal((p.runs.events(alice.id, run.id).find(event => event.type === 'note')?.data as { content: string }).content, 'echo:[REDACTED]');
    } finally { await p.close(); }
  }
});

test('Run event deltas redact known credentials split across text and thinking chunks before persistence', async () => {
  const key = 'synthetic-split-key', content = `before ${key} after`;
  const { p, alice, instances } = await fixture({ async execute(_request, emit) {
    for (const type of ['text_delta', 'thinking_delta']) for (const delta of content) emit({ type, delta });
    return { text: JSON.stringify({ answer: content }), messages: [] };
  } }, key);
  try {
    const run = p.runs.create(alice.id, { instanceId: instances[0]!.id, input: { prompt: 'hello' } });
    const done = await p.runs.wait(alice.id, run.id);
    assert.equal(done.status, 'succeeded');
    for (const type of ['text_delta', 'thinking_delta']) assert.equal(p.runs.events(alice.id, run.id).filter(event => event.type === type).map(event => (event.data as { delta: string }).delta).join(''), 'before [REDACTED] after');
    assert.deepEqual(done.output, { answer: 'before [REDACTED] after' });
  } finally { await p.close(); }
});

test('deleted requests survive a restart only as expiring digests, deletion and counters are atomic', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-replay-'));
  const databasePath = join(root, 'db');
  let calls = 0;
  const executor: RunExecutor = { async execute() {
    calls++;
    return { text: JSON.stringify({ answer: chineseSamples.answer }), messages: [], usage: { inputTokens: 1, outputTokens: 2 } };
  } };
  const { p, alice, agent } = await fixture(executor, undefined, databasePath);
  const input = { agent: agent.id, input: { prompt: 'private-body' } };
  const key = 'private-replay-key';
  try {
    const run = p.runs.create(alice.id, input, key);
    await p.runs.wait(alice.id, run.id);
    const measure = () => p.db.prepare('SELECT sequence, bytes FROM run_event_totals WHERE run_id=?').get(run.id);
    const baseline = p.db.prepare('SELECT max(sequence) AS sequence, sum(length(cast(data AS BLOB))) AS bytes FROM run_events WHERE run_id=?').get(run.id);
    assert.deepEqual(measure(), baseline);
    p.db.exec(`CREATE TRIGGER rollback_test BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    assert.throws(() => p.sessions.delete(alice.id, run.sessionId), /injected/);
    assert.deepEqual(measure(), baseline);
    assert.equal(p.db.prepare('SELECT * FROM deleted_run_keys').get(), undefined);
    p.db.exec('DROP TABLE platform_model_bindings; DROP TABLE platform_model_grants; DROP TABLE administration_audit; ALTER TABLE users DROP COLUMN role; ALTER TABLE users DROP COLUMN enabled; ALTER TABLE applications DROP COLUMN enabled;');
    p.db.exec('DROP TRIGGER rollback_test; DROP TRIGGER count_run_event; DROP TRIGGER uncount_run_event; DROP TABLE run_event_totals; DROP TABLE deleted_run_keys; PRAGMA user_version = 2');
    await p.close();
    const open = () => createPlatform({ databasePath, publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(3), executor });
    const upgraded = open();
    try {
      assert.deepEqual(upgraded.db.prepare('SELECT sequence,bytes FROM run_event_totals WHERE run_id=?').get(run.id), baseline);
      upgraded.sessions.delete(alice.id, run.sessionId);
      for (const table of ['runs', 'run_events', 'run_event_totals']) assert.equal(upgraded.db.prepare(`SELECT * FROM ${table}`).get(), undefined);
      const tombstone = upgraded.db.prepare('SELECT * FROM deleted_run_keys').get();
      assert.ok(tombstone);
      assert.doesNotMatch(JSON.stringify(tombstone), /private-replay-key|private-body/);
    } finally { await upgraded.close(); }
    const restored = open();
    try {
      assert.throws(() => restored.runs.create(alice.id, input, key), { code: 'idempotency_deleted' });
      assert.throws(() => restored.runs.create(alice.id, { ...input, input: { prompt: 'different' } }, key), { code: 'idempotency_conflict' });
      assert.equal(calls, 1);
      restored.db.exec('UPDATE deleted_run_keys SET expires_at = 0');
      const next = restored.runs.create(alice.id, input, key);
      await restored.runs.wait(alice.id, next.id);
      assert.equal(calls, 2);
    } finally { await restored.close(); }
  } finally {
    if (p.db.open) await p.close();
    await rm(root, { recursive: true, force: true });
  }
});
