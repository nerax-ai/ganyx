import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startActionRuntimeServices } from './action-runtime-services';
import Database from 'better-sqlite3';

type Service = Awaited<ReturnType<typeof startActionRuntimeServices>>;
async function call(service: Service, path: string, method = 'GET', body?: unknown) {
  return fetch(new URL(path, service.environment.ACTIONS_RUNTIME_URL), { method, redirect: 'error',
    headers: { authorization: `Bearer ${service.environment.ACTIONS_RUNTIME_TOKEN}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const scope = { ownerId: 'owner-a', sessionId: 'session-a', runId: 'run-a' };
const emptySave = async () => { throw new Error('no artifact expected'); };
async function saveCache(service: Service, key: string, value: string) {
  const reserve = await call(service, '_apis/artifactcache/caches', 'POST', { key, version: 'v1', cacheSize: Buffer.byteLength(value) });
  assert.equal(reserve.status, 200);
  const { cacheId } = await reserve.json() as { cacheId: number };
  assert.ok(Number.isSafeInteger(cacheId) && Number(cacheId) > 0, 'cache protocol IDs must remain positive integers for standard clients');
  const uploaded = await fetch(new URL(`_apis/artifactcache/caches/${cacheId}`, service.environment.ACTIONS_RUNTIME_URL), { method: 'PATCH', headers: {
    authorization: `Bearer ${service.environment.ACTIONS_RUNTIME_TOKEN}`, 'content-range': `bytes 0-${Buffer.byteLength(value) - 1}/*`,
  }, body: value });
  assert.equal(uploaded.status, 204);
  const committed = await call(service, `_apis/artifactcache/caches/${cacheId}`, 'POST', { size: Buffer.byteLength(value) });
  assert.equal(committed.status, 204);
}

test('Actions cache persists immutable committed bytes with owner, namespace, version and token isolation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ganyx-action-cache-'));
  const options = { cacheDirectory: directory, namespace: 'workflow-v1', context: { scope, signal: new AbortController().signal, saveArtifact: emptySave } };
  const a = await startActionRuntimeServices(options), b = await startActionRuntimeServices({ ...options, context: { ...options.context, scope: { ...scope, ownerId: 'owner-b' } } });
  try {
    const unauthorized = await fetch(new URL('_apis/artifactcache/cache?keys=deps&version=v1', a.environment.ACTIONS_RUNTIME_URL));
    assert.equal(unauthorized.status, 401);
    await saveCache(a, 'deps', 'private-cache');
    assert.equal((await call(b, '_apis/artifactcache/cache?keys=deps&version=v1')).status, 204);
    assert.equal((await call(a, '_apis/artifactcache/cache?keys=deps&version=v2')).status, 204);
    assert.equal((await call(a, '_apis/artifactcache/caches', 'POST', { key: 'deps', version: 'v1' })).status, 409);
    const lookup = await call(a, '_apis/artifactcache/cache?keys=missing,deps&version=v1');
    const entry = await lookup.json() as { archiveLocation: string };
    assert.equal((await fetch(entry.archiveLocation.replace(/sig=[^&]+/, 'sig=forged'))).status, 401);
    assert.equal((await fetch(entry.archiveLocation)).status, 200, 'standard cache clients use a scoped signed archive URL without the bearer header');
    const bytes = await fetch(entry.archiveLocation, { headers: { authorization: `Bearer ${a.environment.ACTIONS_RUNTIME_TOKEN}` } });
    assert.equal(await bytes.text(), 'private-cache');
    await a.close();
    const resumed = await startActionRuntimeServices(options);
    try {
      const restored = await call(resumed, '_apis/artifactcache/cache?keys=deps&version=v1');
      assert.equal(restored.status, 200);
      assert.notEqual(resumed.environment.ACTIONS_RUNTIME_TOKEN, a.environment.ACTIONS_RUNTIME_TOKEN);
      assert.equal((await fetch(new URL('_apis/artifactcache/cache?keys=deps&version=v1', resumed.environment.ACTIONS_RUNTIME_URL), { headers: { authorization: `Bearer ${a.environment.ACTIONS_RUNTIME_TOKEN}` } })).status, 401);
    } finally { await resumed.close(); }
    const otherNamespace = await startActionRuntimeServices({ ...options, namespace: 'workflow-v2' });
    try { assert.equal((await call(otherNamespace, '_apis/artifactcache/cache?keys=deps&version=v1')).status, 204); }
    finally { await otherNamespace.close(); }
  } finally { await a.close(); await b.close(); await rm(directory, { recursive: true, force: true }); }
});

test('Actions artifacts use scoped unforgeable blob URLs and finalize once into the existing Worker artifact upload', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ganyx-action-artifact-')), saved: unknown[] = [];
  const service = await startActionRuntimeServices({ cacheDirectory: directory, namespace: 'workflow-v1', context: { scope, signal: new AbortController().signal,
    async saveArtifact(value) { saved.push(value); return { artifactId: 'native-artifact' } as import('@ganyx/contracts').RunArtifact; } } });
  const twirp = (method: string, body: object) => call(service, `twirp/github.actions.results.api.v1.ArtifactService/${method}`, 'POST', body);
  const identity = { workflow_run_backend_id: scope.runId, workflow_job_run_backend_id: scope.sessionId, name: 'report' };
  try {
    assert.equal((await twirp('CreateArtifact', { ...identity, workflow_run_backend_id: 'foreign' })).status, 403);
    const created = await twirp('CreateArtifact', identity); assert.equal(created.status, 200);
    const { signed_upload_url: upload } = await created.json() as { signed_upload_url: string };
    const forged = new URL(upload); forged.searchParams.set('sig', 'upload-1');
    assert.equal((await fetch(forged, { method: 'PUT', body: 'untrusted' })).status, 401);
    assert.equal((await fetch(upload, { method: 'PUT', body: 'artifact-value' })).status, 201);
    assert.equal((await twirp('FinalizeArtifact', { ...identity, size: '999' })).status, 422);
    const [first, duplicate] = await Promise.all([twirp('FinalizeArtifact', { ...identity, size: '14' }), twirp('FinalizeArtifact', { ...identity, size: '14' })]);
    assert.equal(first.status, 200); assert.equal(duplicate.status, 200);
    const finalized = await first.json() as { artifact_id: string };
    assert.match(finalized.artifact_id, /^[1-9][0-9]*$/, 'protobuf artifact IDs must remain decimal uint64 strings');
    assert.deepEqual(saved, [{ name: 'report.zip', mediaType: 'application/zip', contentBase64: Buffer.from('artifact-value').toString('base64') }]);
    assert.equal((await fetch(upload, { method: 'PUT', body: 'replace' })).status, 409);
    const signed = await twirp('GetSignedArtifactURL', identity), { signed_url: download } = await signed.json() as { signed_url: string };
    assert.equal(await (await fetch(download)).text(), 'artifact-value');
    assert.equal((await fetch(download.replace(/sig=[^&]+/, 'sig=download-1'))).status, 401);
    const list = await twirp('ListArtifacts', { workflow_run_backend_id: scope.runId, workflow_job_run_backend_id: scope.sessionId });
    assert.equal(((await list.json()) as { artifacts: unknown[] }).artifacts.length, 1);
    assert.equal((await twirp('DeleteArtifact', identity)).status, 422, 'workflow cannot delete a persisted native artifact through an auxiliary service');
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});

test('Actions services reject malformed ranges and oversize bytes, and cancellation closes owned HTTP without acknowledging unfinished artifact writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ganyx-action-limits-')), stop = new AbortController();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const service = await startActionRuntimeServices({ cacheDirectory: directory, namespace: 'workflow-v1', context: { scope, signal: stop.signal,
    async saveArtifact() { enter(); await held; return { artifactId: 'native-artifact' } as import('@ganyx/contracts').RunArtifact; } } });
  try {
    assert.equal((await call(service, '_apis/artifactcache/caches', 'POST', { key: '../escape', version: 'v1', cacheSize: 3 * 1024 * 1024 })).status, 413);
    const created = await call(service, '_apis/artifactcache/caches', 'POST', { key: 'range', version: 'v1' }), { cacheId } = await created.json() as { cacheId: number };
    const range = await fetch(new URL(`_apis/artifactcache/caches/${cacheId}`, service.environment.ACTIONS_RUNTIME_URL), { method: 'PATCH', headers: { authorization: `Bearer ${service.environment.ACTIONS_RUNTIME_TOKEN}`, 'content-range': 'bytes 999999999999999999999-999999999999999999999/*' }, body: 'x' });
    assert.equal(range.status, 422);
    const identity = { workflow_run_backend_id: scope.runId, workflow_job_run_backend_id: scope.sessionId, name: 'held' };
    const artifact = await call(service, 'twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact', 'POST', identity);
    const { signed_upload_url: upload } = await artifact.json() as { signed_upload_url: string };
    await fetch(upload, { method: 'PUT', body: 'held' });
    const pending = call(service, 'twirp/github.actions.results.api.v1.ArtifactService/FinalizeArtifact', 'POST', { ...identity, size: '4' }).catch(() => undefined);
    await entered; stop.abort();
    let closed = false; const closing = service.close().then(() => { closed = true; });
    await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(closed, false);
    release(); await closing; await pending;
    await assert.rejects(fetch(service.environment.ACTIONS_RUNTIME_URL!));
  } finally { release?.(); await service.close(); await rm(directory, { recursive: true, force: true }); }
});

test('cache segmented uploads reject gaps and overlaps, commit atomically across invocations and restore the newest matching prefix', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ganyx-action-cache-race-'));
  const options = { cacheDirectory: directory, namespace: 'workflow', context: { scope, signal: new AbortController().signal, saveArtifact: emptySave } };
  const a = await startActionRuntimeServices(options), b = await startActionRuntimeServices(options);
  const reserve = async (service: Service, key: string) => {
    const response = await call(service, '_apis/artifactcache/caches', 'POST', { key, version: 'v1' });
    assert.equal(response.status, 200); return (await response.json() as { cacheId: number }).cacheId;
  };
  const patch = (service: Service, id: number, start: number, value: string) => fetch(new URL(`_apis/artifactcache/caches/${id}`, service.environment.ACTIONS_RUNTIME_URL), {
    method: 'PATCH', headers: { authorization: `Bearer ${service.environment.ACTIONS_RUNTIME_TOKEN}`, 'content-range': `bytes ${start}-${start + value.length - 1}/*` }, body: value,
  });
  try {
    const id = await reserve(a, 'deps-a');
    assert.equal((await patch(a, id, 3, 'def')).status, 204);
    assert.equal((await call(a, `_apis/artifactcache/caches/${id}`, 'POST', { size: 3 })).status, 422);
    assert.equal((await patch(a, id, 2, 'cd')).status, 409);
    assert.equal((await patch(a, id, 0, 'abc')).status, 204);
    assert.equal((await call(a, `_apis/artifactcache/caches/${id}`, 'POST', { size: 6 })).status, 204);
    assert.equal((await patch(a, id, 0, 'z')).status, 404);
    const [left, right] = await Promise.all([reserve(a, 'same'), reserve(b, 'same')]);
    await patch(a, left, 0, 'winner-a'); await patch(b, right, 0, 'winner-b');
    const commits = await Promise.all([call(a, `_apis/artifactcache/caches/${left}`, 'POST', { size: 8 }), call(b, `_apis/artifactcache/caches/${right}`, 'POST', { size: 8 })]);
    assert.deepEqual(commits.map(response => response.status).sort(), [204, 409]);
    await saveCache(b, 'deps-b', 'latest');
    const restored = await call(a, '_apis/artifactcache/cache?keys=missing,deps-&version=v1');
    assert.equal(restored.status, 200, 'standard restore keys are prefixes, not only exact keys');
    const location = await restored.json() as { cacheKey: string; archiveLocation: string };
    assert.equal(location.cacheKey, 'deps-b');
    assert.equal(await (await fetch(location.archiveLocation, { headers: { authorization: `Bearer ${a.environment.ACTIONS_RUNTIME_TOKEN}` } })).text(), 'latest');
    assert.equal((await call(a, '_apis/artifactcache/cache?keys=deps-a&version=v1')).status, 200);
  } finally { await a.close(); await b.close(); await rm(directory, { recursive: true, force: true }); }
});

test('temporary Actions credentials cannot be persisted as cache or artifact bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ganyx-action-credential-')); let saved = 0;
  const service = await startActionRuntimeServices({ cacheDirectory: directory, namespace: 'workflow', context: { scope, signal: new AbortController().signal,
    async saveArtifact() { saved++; throw new Error('must reject before native storage'); } } });
  try {
    const token = service.environment.ACTIONS_RUNTIME_TOKEN;
    const reserve = await call(service, '_apis/artifactcache/caches', 'POST', { key: 'secret', version: 'v1' });
    const { cacheId } = await reserve.json() as { cacheId: number };
    const upload = await fetch(new URL(`_apis/artifactcache/caches/${cacheId}`, service.environment.ACTIONS_RUNTIME_URL), { method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-range': `bytes 0-${token.length - 1}/*` }, body: token });
    assert.equal(upload.status, 422);
    const middle = Math.floor(token.length / 2);
    for (const [start, value] of [[0, token.slice(0, middle)], [middle, token.slice(middle)]] as const) {
      assert.equal((await fetch(new URL(`_apis/artifactcache/caches/${cacheId}`, service.environment.ACTIONS_RUNTIME_URL), { method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-range': `bytes ${start}-${start + value.length - 1}/*` }, body: value })).status, 204);
    }
    assert.equal((await call(service, `_apis/artifactcache/caches/${cacheId}`, 'POST', { size: token.length })).status, 422, 'split bytes must be rechecked at commit');
    assert.equal((await call(service, '_apis/artifactcache/cache?keys=secret&version=v1')).status, 204);
    const created = await call(service, 'twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact', 'POST', {
      workflow_run_backend_id: scope.runId, workflow_job_run_backend_id: scope.sessionId, name: 'secret',
    });
    const { signed_upload_url: url } = await created.json() as { signed_upload_url: string };
    assert.equal((await fetch(url, { method: 'PUT', body: token })).status, 422);
    assert.equal((await fetch(`${url}&comp=block&blockid=YQ==`, { method: 'PUT', body: token.slice(0, middle) })).status, 201);
    assert.equal((await fetch(`${url}&comp=block&blockid=Yg==`, { method: 'PUT', body: token.slice(middle) })).status, 201);
    assert.equal((await fetch(`${url}&comp=blocklist`, { method: 'PUT', body: '<BlockList><Latest>YQ==</Latest><Latest>Yg==</Latest></BlockList>' })).status, 422);
    assert.equal(saved, 0);
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});

test('cache quotas are enforced across namespaces and expired entries are not restored', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ganyx-action-cache-quota-'));
  const options = { cacheDirectory: directory, namespace: 'one', context: { scope, signal: new AbortController().signal, saveArtifact: emptySave } };
  const a = await startActionRuntimeServices(options), b = await startActionRuntimeServices({ ...options, namespace: 'two' });
  try {
    for (let index = 0; index < 128; index++) await saveCache(a, `key-${index}`, 'x');
    const reserve = await call(b, '_apis/artifactcache/caches', 'POST', { key: 'one-more', version: 'v1' });
    const { cacheId } = await reserve.json() as { cacheId: number };
    await fetch(new URL(`_apis/artifactcache/caches/${cacheId}`, b.environment.ACTIONS_RUNTIME_URL), { method: 'PATCH', headers: {
      authorization: `Bearer ${b.environment.ACTIONS_RUNTIME_TOKEN}`, 'content-range': 'bytes 0-0/*',
    }, body: 'y' });
    assert.equal((await call(b, `_apis/artifactcache/caches/${cacheId}`, 'POST', { size: 1 })).status, 429);
    const db = new Database(join(directory, 'actions.sqlite'));
    try { db.prepare('UPDATE action_cache_entries SET created_at = ?').run(Date.now() - 8 * 86400_000); } finally { db.close(); }
    assert.equal((await call(a, '_apis/artifactcache/cache?keys=key-0&version=v1')).status, 204);
    assert.equal((await call(b, `_apis/artifactcache/caches/${cacheId}`, 'POST', { size: 1 })).status, 204, 'expired entries are reclaimed in the same commit transaction');
  } finally { await a.close(); await b.close(); await rm(directory, { recursive: true, force: true }); }
});

test('the optional cache refuses an unrelated database without resetting it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ganyx-action-cache-database-')), file = join(directory, 'actions.sqlite');
  const db = new Database(file); db.exec('CREATE TABLE preserved (value TEXT); INSERT INTO preserved VALUES (\'user-data\')'); db.close(); await chmod(file, 0o600);
  try {
    await assert.rejects(startActionRuntimeServices({ cacheDirectory: directory, namespace: 'workflow', context: { scope, signal: new AbortController().signal, saveArtifact: emptySave } }), /unsupported_action_cache_database/);
    const verify = new Database(file);
    try {
      assert.deepEqual(verify.prepare('SELECT value FROM preserved').get(), { value: 'user-data' });
      assert.equal(verify.prepare("SELECT name FROM sqlite_master WHERE name = 'action_cache_entries'").get(), undefined);
    } finally { verify.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('artifact block assembly validates bounds, ordering and digest before native finalization', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ganyx-action-blocks-')), saved: string[] = [];
  const service = await startActionRuntimeServices({ cacheDirectory: directory, namespace: 'workflow', context: { scope, signal: new AbortController().signal,
    async saveArtifact(value) { saved.push(Buffer.from(value.contentBase64, 'base64').toString()); return { artifactId: 'native' } as import('@ganyx/contracts').RunArtifact; } } });
  const identity = { workflow_run_backend_id: scope.runId, workflow_job_run_backend_id: scope.sessionId, name: 'blocks' };
  try {
    const created = await call(service, 'twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact', 'POST', identity);
    const { signed_upload_url: upload } = await created.json() as { signed_upload_url: string };
    const put = (query: string, bytes: string | Buffer) => fetch(`${upload}&${query}`, { method: 'PUT', body: typeof bytes === 'string' ? bytes : Uint8Array.from(bytes) });
    assert.equal((await put('comp=block&blockid=YQ==', 'a')).status, 201);
    assert.equal((await put('comp=block&blockid=Yg==', 'b')).status, 201);
    assert.equal((await put('comp=blocklist', '<BlockList><Latest>missing</Latest></BlockList>')).status, 422);
    assert.equal((await put('comp=blocklist', '<BlockList><Latest>Yg==</Latest><Latest>Yg==</Latest></BlockList>')).status, 422);
    assert.equal((await put('comp=blocklist', '<?xml version="1.0"?><BlockList><Latest>Yg==</Latest><Latest>YQ==</Latest></BlockList>')).status, 201);
    assert.equal((await call(service, 'twirp/github.actions.results.api.v1.ArtifactService/FinalizeArtifact', 'POST', { ...identity, size: '2', hash: 'sha256:invalid' })).status, 422);
    assert.equal(saved.length, 0);
    assert.equal((await call(service, 'twirp/github.actions.results.api.v1.ArtifactService/FinalizeArtifact', 'POST', { ...identity, size: '2' })).status, 200);
    assert.deepEqual(saved, ['ba']);
    const tooLarge = await call(service, 'twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact', 'POST', { ...identity, name: 'large' });
    const { signed_upload_url: large } = await tooLarge.json() as { signed_upload_url: string };
    assert.equal((await fetch(`${large}&comp=block&blockid=YQ==`, { method: 'PUT', body: Buffer.alloc(2 * 1024 * 1024) })).status, 201);
    assert.equal((await fetch(`${large}&comp=block&blockid=Yg==`, { method: 'PUT', body: 'x' })).status, 413, 'one archive cannot retain more than the native per-artifact limit');
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});

test('cache limits fragment metadata as well as byte count', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ganyx-action-fragments-'));
  const service = await startActionRuntimeServices({ cacheDirectory: directory, namespace: 'workflow', context: { scope, signal: new AbortController().signal, saveArtifact: emptySave } });
  try {
    const response = await call(service, '_apis/artifactcache/caches', 'POST', { key: 'fragments', version: 'v1' });
    const { cacheId } = await response.json() as { cacheId: number };
    for (let start = 0; start <= 128; start++) {
      const uploaded = await fetch(new URL(`_apis/artifactcache/caches/${cacheId}`, service.environment.ACTIONS_RUNTIME_URL), { method: 'PATCH',
        headers: { authorization: `Bearer ${service.environment.ACTIONS_RUNTIME_TOKEN}`, 'content-range': `bytes ${start}-${start}/*` }, body: 'x' });
      assert.equal(uploaded.status, start < 128 ? 204 : 429, 'a byte limit alone must not allow millions of Map entries');
    }
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});
