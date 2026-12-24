import { createApp } from './app';
import { serve } from '@hono/node-server';
import { createPlatform } from './platform';
import { loadConfig } from './config';
import { loadExtensionModule } from './extension-module';

const config = await loadConfig();
const platform = createPlatform(config.platform);
const server = serve({
  hostname: config.host, port: config.port, fetch: createApp(platform).fetch,
}, () => console.log(`Ganyx server: ${config.platform.publicOrigin}`));
let stopping = false;
let reloading = false;
if (config.extensionModule) process.on('SIGHUP', () => {
  if (stopping || reloading) return;
  reloading = true;
  void (async () => {
    const { plugins, assets } = await loadExtensionModule(config.extensionModule!);
    if (stopping) return;
    const result = platform.extensions.install(plugins, assets);
    console.log(`Ganyx extensions reloaded: ${result.added} added, ${result.retained} retained`);
  })().catch(() => {
    // Native module exceptions may contain secrets; failure must not disturb the live catalog or leak the cause.
    console.error('Ganyx Extension reload failed; previous versions retained');
  }).finally(() => { reloading = false; });
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void (async () => {
    if (stopping) return;
    stopping = true;
    let failure: unknown;
    try { await platform.close(); } catch (error) { failure = error; }
    const timer = setTimeout(() => { if ('closeAllConnections' in server) server.closeAllConnections(); }, 5_000);
    timer.unref();
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    try { await closed; } finally { clearTimeout(timer); }
    if (failure) throw failure;
  })().catch(() => { process.exitCode = 1; }); });
}
