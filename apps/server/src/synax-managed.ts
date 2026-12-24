/** Independent Synax host for the three protocol plugins distributed with Ganyx. No Ganyx DB or app routes. */
import { mkdir, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { ManagedGateway, gatewayHandler } from '@synax-ai/server';
import { managedProvider } from './model-provider';
import { readTextSecret } from './config';

const env = process.env,
  root = resolve(env.SYNAX_MANAGED_DATA_DIR ?? 'synax-data'),
  keyPath = env.SYNAX_MANAGED_KEY_FILE;
if (!keyPath) throw Error('SYNAX_MANAGED_KEY_FILE_required');
const info = await stat(keyPath);
if (!info.isFile() || info.size !== 32 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0))
  throw Error('invalid_gateway_key_file');
await mkdir(root, { recursive: true, mode: 0o700 });
const dir = await stat(root);
if (!dir.isDirectory() || (process.platform !== 'win32' && (dir.mode & 0o077) !== 0))
  throw Error('invalid_gateway_data_directory');
const allowedPrivateOrigins = (env.SYNAX_MANAGED_ALLOWED_PRIVATE_ORIGINS ?? '').split(',').filter(Boolean);
for (const origin of allowedPrivateOrigins) {
  const parsed = new URL(origin);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin)
    throw Error('invalid_private_origin_policy');
}
const port = Number(env.SYNAX_MANAGED_PORT ?? 3091);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid_gateway_port');
const key = new Uint8Array(await readFile(keyPath));
const admin = await readTextSecret(env.SYNAX_MANAGED_ADMIN_TOKEN_FILE);
const inference = await readTextSecret(env.SYNAX_MANAGED_INFERENCE_TOKEN_FILE);
const gateway = new ManagedGateway({
  file: resolve(root, 'synax-models.bin'),
  key,
  provider: managedProvider({ allowedPrivateOrigins }),
});
const handle = gatewayHandler(gateway, { admin, inference });
const server = serve({ hostname: env.SYNAX_MANAGED_HOST ?? '127.0.0.1', port, fetch: handle }, () =>
  console.log('Synax managed gateway ready'),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close();
    void gateway.close().catch(() => {
      process.exitCode = 1;
    });
  });
}
