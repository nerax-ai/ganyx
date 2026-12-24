import { createRoute, z } from '@hono/zod-openapi';
import { streamSSE } from 'hono/streaming';
import { extensionHostSchema, extensionCommandSchema, extensionConfigureSchema, jsonSchema } from '@ganyx/contracts';
import type { Platform } from './platform';
import { idParams, input, responses, type ApiApp } from './http';
import { ApiError, notFound } from './errors';

export function registerExtensionHostRoutes(app: ApiApp, platform: Platform) {
  const base = '/v1/instances/{id}/ui/{hostId}', params = idParams.extend({ hostId: z.uuid() });
  const streams = new Map<string, number>();
  app.openapi(createRoute({ method: 'get', path: '/v1/instances/{id}/ui', operationId: 'getInstanceExtensionHost', tags: ['Extensions'],
    request: { params: idParams }, responses: responses(extensionHostSchema) }), async c =>
    c.json(extensionHostSchema.parse(await platform.extensionHosts.ui(c.get('auth').user.id, c.req.valid('param').id)), 200));
  app.openapi(createRoute({ method: 'get', path: base, operationId: 'getExtensionDirectory', tags: ['Extensions'],
    request: { params }, responses: responses(jsonSchema) }), async c => {
    const { id, hostId } = c.req.valid('param');
    return c.json(jsonSchema.parse((await platform.extensionHosts.ui(c.get('auth').user.id, id, hostId)).directory), 200);
  });
  app.openapi(createRoute({ method: 'post', path: `${base}/commands`, operationId: 'executeExtensionCommand', tags: ['Extensions'],
    request: { params, body: input(extensionCommandSchema) }, responses: { ...responses(jsonSchema), 204: { description: 'Native command completed' } } }), async c => {
    const { id, hostId } = c.req.valid('param'), value = c.req.valid('json');
    await platform.extensionHosts.execute(c.get('auth').user.id, id, hostId, value.reference, value.generation, value.args, c.req.raw.signal);
    return c.body(null, 204);
  });
  app.openapi(createRoute({ method: 'post', path: `${base}/configure`, operationId: 'configureInstanceExtension', tags: ['Extensions'],
    request: { params, headers: z.object({ 'x-cortx-ui-contribution': z.string().min(1).max(512), 'x-cortx-ui-generation': z.coerce.number().int().positive() }),
      body: input(extensionConfigureSchema) }, responses: responses(z.object({ ok: z.literal(true) }).strict()) }), async c => {
    const { id, hostId } = c.req.valid('param'), headers = c.req.valid('header');
    return c.json(await platform.extensionHosts.configure(c.get('auth').user.id, id, hostId,
      headers['x-cortx-ui-contribution'], headers['x-cortx-ui-generation'], c.req.valid('json')), 200);
  });
  app.openapi(createRoute({ method: 'get', path: `${base}/assets/{owner}/{contribution}/{generation}/{asset}/{digest}`, operationId: 'getExtensionAsset', tags: ['Extensions'],
    request: { params: params.extend({ owner: z.string().min(1).max(128), contribution: z.string().min(1).max(128),
      generation: z.coerce.number().int().positive(), asset: z.string().min(1).max(128), digest: z.string().regex(/^[a-f0-9]{64}$/) }) },
    responses: { ...responses(jsonSchema), 200: { description: 'Reviewed native static asset with pinned digest', content: Object.fromEntries(
      ['text/javascript', 'text/css', 'image/png', 'image/jpeg', 'image/webp', 'font/woff2'].map(type => [type, { schema: z.string() }])) } } }), async c => {
    const value = c.req.valid('param');
    const asset = await platform.extensionHosts.asset(c.get('auth').user.id, value.id, value.hostId, value.owner, value.contribution, value.generation, value.asset, value.digest);
    if (!asset) throw notFound();
    return new Response(asset.data.slice().buffer, { headers: { 'content-type': asset.mediaType, 'content-length': String(asset.bytes),
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff', etag: `"${asset.sha256}"` } });
  });
  app.openapi(createRoute({ method: 'get', path: `${base}/events`, operationId: 'streamExtensionEvents', tags: ['Extensions'], request: { params },
    responses: { ...responses(jsonSchema), 200: { description: 'Native Registry directory invalidation; disable interaction on disconnect and reload the host after binding changes',
      content: { 'text/event-stream': { schema: z.string() } } } } }), async c => {
    const auth = c.get('auth'), { id, hostId } = c.req.valid('param');
    const count = streams.get(auth.user.id) ?? 0;
    if (count >= 8 || [...streams.values()].reduce((sum, value) => sum + value, 0) >= 128) throw new ApiError('stream_limit', 429, 'Extension event subscription limit reached');
    streams.set(auth.user.id, count + 1);
    const release = () => {
      const remaining = (streams.get(auth.user.id) ?? 1) - 1;
      if (remaining) streams.set(auth.user.id, remaining); else streams.delete(auth.user.id);
    };
    let watcher;
    try { watcher = await platform.extensionHosts.watch(auth.user.id, id, hostId); }
    catch (error) { release(); throw error; }
    const { signal, subscription, close } = watcher;
    c.header('x-accel-buffering', 'no');
    return streamSSE(c, async stream => {
      const abort = () => stream.abort();
      signal.addEventListener('abort', abort, { once: true });
      let pending = subscription.next(), heartbeat = Date.now();
      try {
        if (signal.aborted) return;
        await stream.write(': connected\n\n');
        while (!stream.aborted) {
          platform.auth.resolve(auth.token, auth.method);
          signal.throwIfAborted();
          const next = await Promise.race([pending, stream.sleep(250).then(() => undefined)]);
          if (next?.done) break;
          if (next) {
            await stream.writeSSE({ data: JSON.stringify({ cursor: next.value.type === 'event' ? next.value.cursor : next.value.watermark }) });
            pending = subscription.next();
          } else if (Date.now() - heartbeat > 15_000) { await stream.write(': keepalive\n\n'); heartbeat = Date.now(); }
        }
      } catch { /* No plugin errors, paths, or credentials are exposed on this notification channel. */ }
      finally {
        signal.removeEventListener('abort', abort);
        try { await close(); } finally { release(); }
      }
    });
  });
}
