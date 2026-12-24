import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';

test('portable internal archives match provenance and the npm lock without private Git or developer paths', async () => {
  const vendor = new URL('../vendor/', import.meta.url);
  const provenance = JSON.parse(await readFile(new URL('provenance.json', vendor), 'utf8')) as {
    name: string; version: string; archive: string; sourceCommit: string; sha256: string;
  }[];
  const lockText = await readFile(new URL('../../../package-lock.json', import.meta.url), 'utf8');
  const lock = JSON.parse(lockText) as { packages: Record<string, { version?: string; resolved?: string; integrity?: string; link?: boolean }> };
  assert.equal(provenance.length, 14);
  assert.equal(new Set(provenance.map(value => value.name)).size, provenance.length);
  assert.equal(new Set(provenance.map(value => value.archive)).size, provenance.length);
  assert.deepEqual((await readdir(vendor)).filter(value => value.endsWith('.tgz')).sort(), provenance.map(value => value.archive).sort());
  for (const entry of provenance) {
    assert.match(entry.archive, /^[a-z0-9][a-z0-9.-]*\.tgz$/);
    assert.match(entry.sourceCommit, /^[a-f0-9]{40}$/);
    const content = await readFile(new URL(entry.archive, vendor));
    assert.equal(createHash('sha256').update(content).digest('hex'), entry.sha256, entry.name);
    const installed = lock.packages[`node_modules/${entry.name}`];
    assert.equal(installed?.version, entry.version);
    assert.equal(installed?.resolved, `file:apps/server/vendor/${entry.archive}`);
    assert.equal(installed?.integrity, `sha512-${createHash('sha512').update(content).digest('base64')}`);
  }
  for (const [path, value] of Object.entries(lock.packages)) {
    if (!value.resolved || !path.startsWith('node_modules/')) continue;
    if (value.link) { assert.ok(['apps/server', 'apps/web', 'packages/contracts'].includes(value.resolved), path); continue; }
    assert.ok(value.resolved.startsWith('https://registry.npmjs.org/') || /^file:apps\/server\/vendor\/[a-z0-9][a-z0-9.-]*\.tgz$/.test(value.resolved), path);
  }
});

test('the private Synax documentation rebuild keeps exact runtime and documentation sources', async () => {
  const vendor = new URL('../vendor/', import.meta.url);
  const provenance = JSON.parse(await readFile(new URL('provenance.json', vendor), 'utf8'));
  for (const name of ['sdk', 'core', 'server']) {
    const entry = provenance.find((item: { name: string }) => item.name === `@synax-ai/${name}`);
    assert.equal(entry.version, '0.2.1');
    assert.equal(entry.sourceVersion, '0.2.0');
    assert.equal(entry.sourceCommit, 'd80ae02180297173de7f8cd08c508aa797d5ff8b');
    assert.match(entry.readmeCommit, /^[a-f0-9]{40}$/);
    const installed = new URL(`../../../node_modules/@synax-ai/${name}/`, import.meta.url);
    const manifest = JSON.parse(await readFile(new URL('package.json', installed), 'utf8'));
    assert.equal(manifest.private, true);
    assert.equal(manifest.version, entry.version);
    assert.doesNotMatch(await readFile(new URL('README.md', installed), 'utf8'), /\p{Script=Han}/u);
  }
});
