import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codeRepositoryFixture, buggy } from '../../../tests/fixtures/code-repository';
import { gitHttpsFixture } from '../../../tests/fixtures/git-https';
import { createProcessHandler } from './worker-process';

test('private HTTPS Git fetch and create-only push keep authentication out of check environments, local config and results', { timeout: 30_000 }, async () => {
  const f = await codeRepositoryFixture(), remote = await gitHttpsFixture(f.root);
  try {
    const check = `import assert from 'node:assert/strict';import{readFileSync}from'node:fs';import{add}from'./add.mjs';
assert.equal(add(2,3),5);assert.deepEqual(Object.keys(process.env).filter(key=>key!=='__CF_USER_TEXT_ENCODING'),['PATH']);
const config=readFileSync('.git/config','utf8');assert.ok(!/authorization|extraheader|synthetic-private-git/i.test(config));console.log('private-check-ok');`;
    await writeFile(join(f.source, 'check.mjs'), check);
    await f.git(f.source, ['add', '.']); await f.git(f.source, ['commit', '-m', 'check credential isolation']);
    const baseCommit = await f.git(f.source, ['rev-parse', 'HEAD']); await f.git(f.source, ['push', f.remote, 'HEAD:refs/heads/main']);
    await writeFile(f.policyFile, JSON.stringify({ ...f.policy, repository: remote.repository, baseCommit, git: { credentialFile: remote.credentialFile, caFile: remote.caFile } }));
    const inspected = await f.invoke('inspect_code', {}) as { files: Record<string, string> };
    assert.equal(inspected.files['add.mjs'], buggy);
    const result = await f.invoke('test_and_push_patch', { baseCommit, patch: f.patch() }) as { status: string; branch: string; commit: string; checks: { output: string }[] };
    assert.equal(result.status, 'pushed', JSON.stringify(result)); assert.match(result.checks[0]!.output, /private-check-ok/);
    assert.equal(await f.git(f.remote, ['rev-parse', 'main']), baseCommit);
    assert.equal(await f.git(f.remote, ['rev-parse', result.branch]), result.commit);
    assert.ok(remote.requests.some(request => request.path.endsWith('/git-receive-pack')));
    assert.ok(remote.requests.every(request => request.authorization === remote.authorization));
    assert.ok(!JSON.stringify({ inspected, result }).includes(remote.token));
    assert.deepEqual(await readdir(f.workspaces), []);
  } finally { await remote.close(); await f.close(); }
});

test('invalid, missing and incorrect Git credentials fail closed without exposing a token or updating repository refs', { timeout: 30_000 }, async () => {
  const f = await codeRepositoryFixture(), remote = await gitHttpsFixture(f.root);
  try {
    const before = await f.refs(), entry = remote.credentials.repositories[0]!;
    const configure = async (credentialFile = remote.credentialFile, repository = remote.repository) => writeFile(f.policyFile,
      JSON.stringify({ ...f.policy, repository, git: { credentialFile, caFile: remote.caFile } }));
    await configure();
    for (const credentials of [
      { repositories: [entry, entry] }, { repositories: [{ ...entry, token: 'line\ninjection' }] },
      { repositories: [{ ...entry, repository: `${remote.repository}/../other.git` }] },
      { repositories: [{ ...entry, repository: `${remote.repository}?token=secret` }] },
      { repositories: [{ ...entry, username: 'user:password' }] },
      { repositories: [entry], extra: true }, { repositories: Array(65).fill(entry) },
    ]) {
      await writeFile(remote.credentialFile, JSON.stringify(credentials));
      await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/);
    }
    await writeFile(remote.credentialFile, ' '.repeat(32_001));
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/);
    await writeFile(remote.credentialFile, JSON.stringify(remote.credentials));
    const link = join(f.root, 'linked-credentials.json'); await symlink(remote.credentialFile, link); await configure(link);
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/);
    await configure(join(f.root, 'missing-credentials.json'));
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/);
    await configure(remote.credentialFile, remote.repository.replace('https:', 'http:'));
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/);
    assert.equal(remote.requests.length, 0, 'invalid deployment policy must fail before contacting the server');
    await configure();
    await writeFile(remote.credentialFile, JSON.stringify({ repositories: [{ ...entry, repository: `${remote.repository}/nested.git` }] }));
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/);
    assert.ok(remote.requests.length > 0); assert.ok(remote.requests.every(request => !request.authorization), 'URL prefix matching must not borrow credentials');
    remote.requests.length = 0;
    await writeFile(remote.credentialFile, JSON.stringify({ repositories: [{ ...entry, token: 'wrong-synthetic-token' }] }));
    await assert.rejects(f.invoke('inspect_code', {}), error => error instanceof Error && error.message === 'worker_process_failed');
    assert.ok(remote.requests.length > 0); assert.ok(remote.requests.every(request => request.authorization !== remote.authorization));
    assert.equal(await f.refs(), before); assert.deepEqual(await readdir(f.workspaces), []);
    await rm(link);
  } finally { await remote.close(); await f.close(); }
});

test('Git credentials are exact-repository scoped, private, TLS-verified and never forwarded through redirects', { timeout: 30_000 }, async () => {
  const f = await codeRepositoryFixture(), remote = await gitHttpsFixture(f.root);
  const git = { credentialFile: remote.credentialFile, caFile: remote.caFile };
  const policy = async (transport: object = git) => writeFile(f.policyFile, JSON.stringify({ ...f.policy, repository: remote.repository, git: transport }));
  try {
    await policy();
    await writeFile(remote.credentialFile, JSON.stringify({ repositories: [{ ...remote.credentials.repositories[0], repository: `${remote.origin}/other.git` }] }));
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/);
    assert.ok(remote.requests.every(request => !request.authorization), 'no credential may be borrowed from a different repository');
    await writeFile(remote.credentialFile, JSON.stringify(remote.credentials));
    remote.requests.length = 0; await chmod(remote.credentialFile, 0o644);
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/); assert.equal(remote.requests.length, 0);
    await chmod(remote.credentialFile, 0o600);
    await policy({ credentialFile: remote.credentialFile });
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/); assert.equal(remote.requests.length, 0, 'an untrusted CA must fail before any HTTP credentials');
    await policy(); remote.setMode('redirect');
    await assert.rejects(f.invoke('inspect_code', {}), /worker_process_failed/);
    assert.ok(remote.requests.length > 0); assert.ok(remote.requests.every(request => request.path.startsWith('/remote.git/')));
    assert.deepEqual(await readdir(f.workspaces), []);
  } finally { await remote.close(); await f.close(); }
});

test('cancelling a private Git fetch closes owned connections and clears its temporary checkout', { timeout: 15_000 }, async () => {
  const f = await codeRepositoryFixture(), remote = await gitHttpsFixture(f.root), stop = new AbortController();
  let pending: Promise<unknown> | undefined;
  try {
    remote.setMode('wait');
    await writeFile(f.policyFile, JSON.stringify({ ...f.policy, repository: remote.repository, git: { credentialFile: remote.credentialFile, caFile: remote.caFile } }));
    pending = f.handler('inspect_code')({}, { scope: { ownerId: 'owner', sessionId: 'session', runId: 'run' }, signal: stop.signal });
    void pending.catch(() => {});
    for (let n = 0; !remote.requests.length && n < 200; n++) await delay(10);
    assert.ok(remote.requests.length, 'wait for the real TLS Git fetch before cancelling');
    stop.abort(); await assert.rejects(pending, /worker_process_cancelled/);
    for (let n = 0; remote.connections() && n < 200; n++) await delay(10);
    assert.equal(remote.connections(), 0, 'the cancelled Git transport must release its actual TLS sockets');
    assert.deepEqual(await readdir(f.workspaces), []);
  } finally { stop.abort(); await pending?.catch(() => {}); await remote.close(); await f.close(); }
});

test('private remote Actions use the same repository-bound Git authentication without exposing it to the real workflow',
  { skip: !process.env.GANYX_LEGACY_ACTIONS_MODULE, timeout: 30_000 }, async () => {
    const f = await codeRepositoryFixture(), remote = await gitHttpsFixture(f.root);
    try {
      await writeFile(join(f.source, 'action.yml'), 'name: private proof\nruns:\n  using: node20\n  main: index.cjs\n');
      await writeFile(join(f.source, 'index.cjs'), `const assert=require('node:assert/strict'),fs=require('node:fs');
assert.ok(!Object.keys(process.env).some(k=>/^GIT_|CREDENTIAL|AUTHORIZATION/.test(k)));
assert.ok(!fs.readFileSync(__dirname+'/.git/config','utf8').toLowerCase().includes('extraheader'));
fs.appendFileSync(process.env.GITHUB_OUTPUT,'proof=private-action-ok\\n');`);
      await f.git(f.source, ['add', '.']); await f.git(f.source, ['commit', '-m', 'private action']);
      const sha = await f.git(f.source, ['rev-parse', 'HEAD']); await f.git(f.source, ['push', f.remote, 'HEAD:refs/heads/main']);
      await mkdir(join(f.root, 'fixture')); await f.git(f.source, ['clone', '--bare', f.remote, join(f.root, 'fixture/remote.git')]);
      const repository = `${remote.origin}/fixture/remote.git`;
      await writeFile(remote.credentialFile, JSON.stringify({ repositories: [{ ...remote.credentials.repositories[0], repository }] }));
      const bundle = join(f.root, 'bundle'), policy = join(f.root, 'sources.json'); await mkdir(bundle);
      const ref = `fixture/remote@${sha}`;
      await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ steps: [{ uses: ref }] }));
      await writeFile(policy, JSON.stringify({ sourceOrigin: remote.origin, allowedActions: [ref], git: { credentialFile: remote.credentialFile, caFile: remote.caFile } }));
      const handler = createProcessHandler({ file: resolve(process.env.GANYX_ACTIONS_RUNTIME!), args: [resolve('deploy/legacy-actions-runner.mjs'),
        resolve(process.env.GANYX_LEGACY_ACTIONS_MODULE!), bundle, 'workflow.json', policy], env: { PATH: process.env.PATH! }, timeoutMs: 15_000 });
      const result = await handler({}, { scope: { ownerId: 'owner', sessionId: 'session', runId: 'run' }, signal: new AbortController().signal }) as { steps: { outputs: Record<string, string> }[] };
      assert.equal(result.steps[0]!.outputs.proof, 'private-action-ok');
      assert.ok(remote.requests.length > 0); assert.ok(remote.requests.every(request => request.authorization === remote.authorization));
      assert.ok(!JSON.stringify(result).includes(remote.token));
    } finally { await remote.close(); await f.close(); }
  });
