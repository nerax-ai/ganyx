import { build } from 'esbuild';
import { cp } from 'node:fs/promises';

// Mirror source paths so SQL assets resolve identically in source and built code.
await build({
  entryPoints: ['apps/server/src/server.ts', 'apps/server/src/identity.ts'],
  outbase: '.',
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  external: ['better-sqlite3', 'argon2'],
});
await cp('migration', 'dist/migration', { recursive: true });
