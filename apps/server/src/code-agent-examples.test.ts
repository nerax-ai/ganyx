import { chineseSamples } from './locales/zh-CN.samples';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { agentDefinitionSchema } from '@ganyx/contracts';
import { defineCodeAgents, codeWorkspaceActions } from './code-agent-examples';
import { codeRepositoryFixture, buggy } from '../../../tests/fixtures/code-repository';
import { setTimeout as delay } from 'node:timers/promises';

test('review/fixbug are optional ordinary Agent definitions and existing Worker tool declarations', () => {
  const repository = { id: 'repo', revision: 1 }, workspace = { id: 'workspace', revision: 2 }, artifacts = { id: 'artifacts', revision: 1 };
  const agents = defineCodeAgents({ repository, workspace, artifacts });
  assert.deepEqual(agentDefinitionSchema.parse(agents.review), agents.review);
  assert.deepEqual(agentDefinitionSchema.parse(agents.fixbug), agents.fixbug);
  assert.deepEqual(agents.review.subAgents, { maxCalls: 2, maxConcurrent: 2 });
  assert.deepEqual(agents.review.resources, [repository, artifacts]);
  assert.deepEqual(agents.fixbug.resources, [repository, workspace, artifacts]);
  assert.deepEqual(codeWorkspaceActions.map(action => [action.id, action.sideEffects]), [['inspect_code', 'read'], ['test_and_push_patch', 'write']]);
  repository.revision = 99;
  assert.equal(agents.review.resources[0]!.revision, 1, 'the sample must not keep mutable caller references');
});

test('the fixed Git CLI inspects pinned source, runs actual checks, and creates only a new branch after tests pass', async () => {
  const f = await codeRepositoryFixture();
  try {
    const before = await f.refs();
    const inspected = await f.invoke('inspect_code', {}) as { baseCommit: string; files: Record<string, string> };
    assert.equal(inspected.baseCommit, f.baseCommit); assert.equal(inspected.files['add.mjs'], buggy);
    assert.match(inspected.files['check.mjs']!, /assert.equal/);
    assert.equal(await f.refs(), before, 'inspection cannot publish a ref');
    const failed = await f.invoke('test_and_push_patch', { baseCommit: f.baseCommit, patch: f.patch('add.mjs', 'a * b') }) as { status: string; branch: null; checks: { exitCode: number; output: string }[] };
    assert.equal(failed.status, 'tests_failed'); assert.equal(failed.branch, null); assert.notEqual(failed.checks[0]!.exitCode, 0);
    assert.match(failed.checks[0]!.output, /AssertionError/);
    assert.ok(!failed.checks[0]!.output.includes(f.workspaces), 'diagnostics replace private workspace paths');
    assert.equal(await f.refs(), before, 'a failing test must not push anything');
    const done = await f.invoke('test_and_push_patch', { baseCommit: f.baseCommit, patch: f.patch() }) as { status: string; branch: string; commit: string; baseCommit: string; checks: { exitCode: number }[] };
    assert.equal(done.status, 'pushed'); assert.match(done.branch, /^ganyx\/[a-f0-9-]{36}$/);
    assert.equal(done.baseCommit, f.baseCommit); assert.equal(done.checks[0]!.exitCode, 0);
    assert.equal(await f.git(f.remote, ['rev-parse', 'main']), f.baseCommit);
    assert.equal(await f.git(f.remote, ['rev-parse', done.branch]), done.commit);
    assert.equal(await f.git(f.remote, ['rev-parse', `${done.branch}^`]), f.baseCommit);
    assert.equal(await f.git(f.remote, ['show', `${done.branch}:add.mjs`]), 'export const add = (a, b) => a + b;');
    assert.equal((await f.refs()).split('\n').length, 2);
    assert.deepEqual(await readdir(f.workspaces), []);
    assert.equal(await readFile(join(f.source, 'add.mjs'), 'utf8'), buggy, 'the original repository is unchanged');
  } finally { await f.close(); }
});

test('the Git CLI rejects stale bases, command overrides, out-of-scope patches and changed check definitions without publishing', async () => {
  const f = await codeRepositoryFixture();
  try {
    const before = await f.refs();
    const check = await readFile(join(f.source, 'check.mjs'), 'utf8');
    for (const input of [
      { baseCommit: '0'.repeat(40), patch: f.patch() },
      { baseCommit: f.baseCommit, patch: f.patch(), command: '/bin/sh' },
      { baseCommit: f.baseCommit, patch: f.patch('other.mjs') },
      { baseCommit: f.baseCommit, patch: `diff --git a/check.mjs b/check.mjs\n--- a/check.mjs\n+++ b/check.mjs\n@@ -1 +1 @@\n-${check.trim()}\n+process.exit(0);\n` },
      { baseCommit: f.baseCommit, patch: 'diff --git a/add.mjs b/add.mjs\nold mode 100644\nnew mode 100755\n' },
    ]) await assert.rejects(f.invoke('test_and_push_patch', input), /worker_process_failed/);
    await assert.rejects(f.invoke('inspect_code', { repository: '/another/repo' }), /worker_process_failed/);
    await writeFile(f.policyFile, JSON.stringify({ ...f.policy, baseCommit: '0'.repeat(40) }));
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/);
    assert.equal(await f.refs(), before); assert.deepEqual(await readdir(f.workspaces), []);
  } finally { await f.close(); }
});

test('a successful check that mutates the inspected source cannot publish a different change', async () => {
  const f = await codeRepositoryFixture();
  try {
    await writeFile(f.policyFile, JSON.stringify({ ...f.policy, checks: [{ name: 'mutator', file: process.execPath,
      args: ['--input-type=module', '-e', "import {writeFileSync} from 'node:fs'; writeFileSync('other.mjs','unapproved change');"] }] }));
    const before = await f.refs();
    await assert.rejects(f.invoke('test_and_push_patch', { baseCommit: f.baseCommit, patch: f.patch() }), /worker_process_failed/);
    assert.equal(await f.refs(), before); assert.deepEqual(await readdir(f.workspaces), []);
  } finally { await f.close(); }
});

test('an approved UTF-8 patch retains non-ASCII source bytes in the published commit', async () => {
  const f = await codeRepositoryFixture();
  try {
    const done = await f.invoke('test_and_push_patch', { baseCommit: f.baseCommit, patch: f.patch('add.mjs', `a + b /* ${chineseSamples.addition} */`) }) as { status: string; branch: string };
    assert.equal(done.status, 'pushed');
    assert.equal(await f.git(f.remote, ['show', `${done.branch}:add.mjs`]), `export const add = (a, b) => a + b /* ${chineseSamples.addition} */;`);
  } finally { await f.close(); }
});

test('approved source filenames cannot disappear through JavaScript object prototype setters', async () => {
  const f = await codeRepositoryFixture();
  try {
    await writeFile(join(f.source, '__proto__'), 'literal repository content');
    await f.git(f.source, ['add', '--', '__proto__']); await f.git(f.source, ['commit', '-m', 'add literal filename']);
    const baseCommit = await f.git(f.source, ['rev-parse', 'HEAD']);
    await f.git(f.source, ['push', f.remote, 'HEAD:refs/heads/main']);
    await writeFile(f.policyFile, JSON.stringify({ ...f.policy, baseCommit, contextFiles: ['__proto__'] }));
    const result = await f.invoke('inspect_code', {}) as { files: Record<string, string> };
    assert.equal(Object.hasOwn(result.files, '__proto__'), true);
    assert.equal(result.files['__proto__'], 'literal repository content');
  } finally { await f.close(); }
});

test('cancelling the actual fixed check cleans its workspace and does not publish a branch', async () => {
  const f = await codeRepositoryFixture(), stop = new AbortController();
  let running: Promise<unknown> | undefined;
  try {
    const marker = join(f.root, 'check-started');
    await writeFile(f.policyFile, JSON.stringify({ ...f.policy, checks: [{ name: 'wait', file: process.execPath,
      args: ['--input-type=module', '-e', `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'started'); setInterval(()=>{},1000);`] }] }));
    const before = await f.refs();
    running = f.handler('test_and_push_patch')({ baseCommit: f.baseCommit, patch: f.patch() }, { scope: { ownerId: 'owner', sessionId: 'session', runId: 'run' }, signal: stop.signal });
    void running.catch(() => {});
    let started = false;
    for (let n = 0; n < 300; n++) { try { await readFile(marker); started = true; break; } catch { await delay(5); } }
    assert.equal(started, true, 'cancel only after the actual check process has started');
    stop.abort(); await assert.rejects(running, /worker_process_cancelled/);
    assert.equal(await f.refs(), before); assert.deepEqual(await readdir(f.workspaces), []);
  } finally { stop.abort(); await running?.catch(() => {}); await f.close(); }
});
