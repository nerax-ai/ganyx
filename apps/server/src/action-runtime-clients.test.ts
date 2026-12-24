import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { startActionRuntimeServices } from './action-runtime-services';

// Optional upstream clients stay outside the platform dependency graph; versions are checked before use.
test('standard @actions cache and artifact clients round-trip their real tar/zip archives through the compatibility service',
  { skip: !process.env.GANYX_ACTIONS_CLIENT_FIXTURE, timeout: 30_000 }, async () => {
    const require = createRequire(join(process.env.GANYX_ACTIONS_CLIENT_FIXTURE!, 'package.json'));
    assert.equal(require('@actions/cache/package.json').version, '4.1.0');
    assert.equal(require('@actions/artifact/package.json').version, '2.3.2');
    const cache = require('@actions/cache'), { DefaultArtifactClient } = require('@actions/artifact');
    const root = await mkdtemp(join(tmpdir(), 'ganyx-action-clients-')), directory = join(root, 'cache'), files = join(root, 'files');
    await mkdir(directory, { mode: 0o700 }); await mkdir(files);
    const source = join(files, 'report.txt'); await writeFile(source, 'standard-client-content');
    const saved: { name: string; contentBase64: string }[] = [];
    const service = await startActionRuntimeServices({ cacheDirectory: directory, namespace: 'standard-clients', context: {
      scope: { ownerId: 'owner', sessionId: 'job', runId: 'run' }, signal: new AbortController().signal,
      async saveArtifact(value) { saved.push(value); return { artifactId: 'native-report' } as import('@ganyx/contracts').RunArtifact; },
    } });
    const environment = { ...service.environment, RUNNER_TEMP: root, GITHUB_WORKSPACE: files, GITHUB_SERVER_URL: 'https://github.com' };
    const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
    Object.assign(process.env, environment);
    try {
      const id = await cache.saveCache([source], 'report-v1'); assert.ok(id > 0);
      await rm(source);
      assert.equal(await cache.restoreCache([source], 'missing', ['report-']), 'report-v1');
      assert.equal(await readFile(source, 'utf8'), 'standard-client-content');
      const client = new DefaultArtifactClient(), result = await client.uploadArtifact('report', [source], files);
      assert.ok(result.id > 0); assert.equal(saved.length, 1); assert.equal(saved[0]!.name, 'report.zip');
      assert.equal(Buffer.from(saved[0]!.contentBase64, 'base64').subarray(0, 2).toString(), 'PK');
      const listing = await client.listArtifacts(); assert.equal(listing.artifacts.length, 1); assert.equal(listing.artifacts[0].id, result.id);
      const download = join(root, 'download'); await client.downloadArtifact(result.id, { path: download });
      assert.equal(await readFile(join(download, 'report.txt'), 'utf8'), 'standard-client-content');
    } finally {
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await service.close(); await rm(root, { recursive: true, force: true });
    }
  });
