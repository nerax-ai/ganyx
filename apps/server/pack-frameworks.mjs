import { cp, mkdir, mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';

// Local source distributions while upstream frameworks are intentionally unpublished.
// No source checkout is modified; npm installation consumes only these portable archives.
const [frameworkRoot, providerRoot, neraxRoot, cortxRoot] = process.argv.slice(2).map(value => resolve(value));
if (!frameworkRoot || !providerRoot) throw new Error('Usage: node apps/server/pack-frameworks.mjs <framework-workspace> <synax-plugins> [nerax-source] [cortx-source]');
const output = join(dirname(fileURLToPath(import.meta.url)), 'vendor');
const sources = [
  ...['logger', 'storage', 'plugin'].map(name => join(neraxRoot ?? join(frameworkRoot, 'nerax'), 'packages', name)),
  ...['sdk', 'core', 'runtime', 'server', 'client'].map(name => join(cortxRoot ?? join(frameworkRoot, 'cortx'), 'packages', name)),
  ...['sdk', 'core', 'server'].map(name => join(frameworkRoot, 'synax', 'packages', name)),
  ...['provider-openai-chat', 'provider-openai-responses', 'provider-anthropic'].map(name => join(providerRoot, name)),
];
const manifests = await Promise.all(sources.map(path => readFile(join(path, 'package.json'), 'utf8').then(JSON.parse)));
// A private documentation rebuild must not upgrade the embedded gateway runtime.
const readmeCommit = process.env.GANYX_SYNAX_README_COMMIT;
const overrides = new Map();
if (readmeCommit) {
  if (!/^[a-f0-9]{40}$/.test(readmeCommit)) throw new Error('Expected an exact Synax README commit');
  const cwd = join(frameworkRoot, 'synax');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  if (git('rev-parse', 'HEAD').trim() !== 'd80ae02180297173de7f8cd08c508aa797d5ff8b' || git('status', '--porcelain').trim()) {
    throw new Error('Expected the clean pinned Synax runtime checkout');
  }
  for (const name of ['sdk', 'core', 'server']) {
    const manifest = manifests.find(item => item.name === `@synax-ai/${name}`);
    const readme = git('show', `${readmeCommit}:packages/${name}/README.md`);
    if (!readme.trim() || /\p{Script=Han}/u.test(readme)) throw new Error(`Expected an English README for ${name}`);
    overrides.set(manifest.name, { readme, sourceVersion: manifest.version });
    manifest.version = '0.2.1';
    manifest.private = true;
  }
}
const versions = new Map(manifests.map(manifest => [manifest.name, manifest.version]));
const securityUpdates = { '@modelcontextprotocol/sdk': '1.32.1', yaml: '2.9.1' };
const scratch = await mkdtemp(join(tmpdir(), 'ganyx-framework-pack-'));
await mkdir(output, { recursive: true });
const provenance = [];
try {
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index], manifest = manifests[index], target = join(scratch, String(index));
    await mkdir(target);
    for (const path of manifest.files ?? ['dist']) await cp(join(source, path), join(target, path), { recursive: true });
    // Provider sources share protocol helpers. Bundle those, not Node/CJS dependencies:
    // Bun-generated dependency bundles are not portable Node ESM distributions.
    if (manifest.name.startsWith('@synax-ai/provider-')) {
      await build({ entryPoints: [join(source, 'src/index.ts')], outfile: join(target, 'dist/index.js'),
        bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24' });
    }
    for (const path of ['LICENSE', 'LICENSE.md', 'README.md']) {
      try { await access(join(source, path)); await cp(join(source, path), join(target, path)); } catch { /* Optional metadata only. */ }
    }
    const override = overrides.get(manifest.name);
    if (override) await writeFile(join(target, 'README.md'), override.readme);
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [name, version] of Object.entries(manifest[field] ?? {})) {
        if (version.startsWith('workspace:')) {
          if (!versions.has(name)) throw new Error(`Missing workspace package ${name}`);
          manifest[field][name] = versions.get(name);
        }
        if (name in securityUpdates) manifest[field][name] = securityUpdates[name];
      }
    }
    delete manifest.devDependencies;
    delete manifest.scripts;
    await writeFile(join(target, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    const [packed] = JSON.parse(execFileSync('npm', ['pack', target, '--ignore-scripts', '--json', '--pack-destination', output], { encoding: 'utf8' }));
    const bytes = await readFile(join(output, packed.filename));
    provenance.push({ name: manifest.name, version: manifest.version, archive: packed.filename,
      sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim(),
      ...(override && { sourceVersion: override.sourceVersion, readmeCommit }),
      dependencyUpdates: Object.fromEntries(Object.entries(securityUpdates).filter(([name]) => manifest.dependencies?.[name])),
      sha256: createHash('sha256').update(bytes).digest('hex') });
    console.log(`${manifest.name}: ${packed.filename}`);
  }
  await writeFile(join(output, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
} finally { await rm(scratch, { recursive: true, force: true }); }
