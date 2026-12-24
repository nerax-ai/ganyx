import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { ApiError } from './errors';
import { errorSchema, runArtifactSchema } from '@ganyx/contracts';
import { input, responses } from './http';
import { WorkerService } from './workers';
import { workerLeaseSchema, workerCompletionSchema, workerClaimResultSchema, workerStartResultSchema, workerHeartbeatResultSchema, workerArtifactUploadSchema } from './worker-contracts';
import { HTTPException } from 'hono/http-exception';

/** Infrastructure-only API. Worker identities cannot use user APIs, and user tokens cannot claim work. */
export function createWorkerApp(workers: WorkerService) {
  const app = new OpenAPIHono<{ Variables: { workerId: string } }>({ defaultHook(result, c) {
    if (!result.success) return c.json({ error: { code: 'invalid_request', message: 'Invalid worker request' } }, 400);
  } });
  app.use('*', (c, next) => bodyLimit({ maxSize: /^\/[0-9a-f-]{36}\/artifacts$/.test(c.req.path) ? 2_800_000 : 160_000,
    onError: c => c.json({ error: { code: 'request_too_large', message: 'Request too large' } }, 413) })(c, next));
  app.use('*', async (c, next) => {
    c.header('cache-control', 'no-store'); c.header('x-content-type-options', 'nosniff');
    const token = c.req.header('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32,4096})$/)?.[1];
    if (!token || c.req.header('origin')) throw new ApiError('unauthenticated', 401, 'Only dedicated worker credentials are allowed');
    c.set('workerId', workers.authenticate(token)); await next();
  });
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: { code: error.code, message: error.message } }, error.status);
    if (error instanceof HTTPException && error.status === 400) return c.json({ error: { code: 'invalid_request', message: 'Malformed worker request' } }, 400);
    return c.json({ error: { code: 'internal_error', message: 'Worker request failed' } }, 500);
  });
  const lease = workerLeaseSchema.strict(), params = z.object({ id: z.string().uuid() });
  app.openapi(createRoute({ method: 'post', path: '/claim', operationId: 'claimWorkerJob', request: { body: input(z.object({}).strict()) }, responses: responses(workerClaimResultSchema) }), c => c.json({ job: workers.claim(c.get('workerId')) }, 200));
  app.openapi(createRoute({ method: 'post', path: '/{id}/start', operationId: 'startWorkerJob', request: { params, body: input(lease) }, responses: responses(workerStartResultSchema) }), c => c.json(workers.start(c.get('workerId'), c.req.valid('param').id, c.req.valid('json')), 200));
  app.openapi(createRoute({ method: 'post', path: '/{id}/heartbeat', operationId: 'heartbeatWorkerJob', request: { params, body: input(lease) }, responses: responses(workerHeartbeatResultSchema) }), c => c.json(workers.heartbeat(c.get('workerId'), c.req.valid('param').id, c.req.valid('json')), 200));
  app.openapi(createRoute({ method: 'post', path: '/{id}/artifacts', operationId: 'saveWorkerArtifact', request: { params, body: input(workerArtifactUploadSchema) }, responses: responses(runArtifactSchema) }), async c =>
    c.json(await workers.saveArtifact(c.get('workerId'), c.req.valid('param').id, c.req.valid('json')), 201));
  app.openapi(createRoute({ method: 'post', path: '/{id}/complete', operationId: 'completeWorkerJob', request: { params, body: input(workerCompletionSchema) }, responses: { ...responses(errorSchema), 204: { description: 'External execution cleanup confirmed and result recorded' } } }), c => {
    workers.complete(c.get('workerId'), c.req.valid('param').id, c.req.valid('json')); return c.body(null, 204);
  });
  app.doc31('/openapi.json', { openapi: '3.1.0', info: { title: 'Ganyx trusted Worker API', version: '0.1.0-dev' }, servers: [{ url: '/internal/workers' }], security: [{ workerAuth: [] }] });
  app.openAPIRegistry.registerComponent('securitySchemes', 'workerAuth', { type: 'http', scheme: 'bearer' });
  return app;
}
