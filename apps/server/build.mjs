import { build } from 'esbuild';
import { cp, realpath, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

// This directory contains generated entries only. Retired modules must not ship on rebuild.
const entries = resolve('dist/apps/server/src/extensions');
const actual = await realpath(entries).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (actual && actual !== entries) throw new Error('Refusing to clean a redirected extension output directory');
await rm(entries, { recursive: true, force: true });

// Keep native/CJS dependencies as npm packages; only bundle our shared source contract.
await build({ entryPoints: ['apps/server/src/server.ts', 'apps/server/src/admin-bootstrap.ts', 'apps/server/src/synax-managed.ts', 'apps/server/src/identity.ts', 'apps/server/src/resource-authoring.ts', 'apps/server/src/connectors.ts', 'apps/server/src/code-agent-examples.ts', 'apps/server/src/worker-client.ts', 'apps/server/src/worker-process.ts', 'apps/server/src/worker-actions.ts', 'apps/server/src/extensions/kubernetes.ts'], outbase: '.', outdir: 'dist',
  bundle: true, platform: 'node', target: 'node24', format: 'esm', packages: 'external',
  alias: { '@ganyx/contracts': resolve('packages/contracts/src/index.ts') } });
await cp('migration', 'dist/migration', { recursive: true });
await cp('deploy', 'dist/deploy', { recursive: true });
