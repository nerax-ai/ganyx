import { createRoute, z } from '@hono/zod-openapi';
import { createEnvironmentSchema, updateEnvironmentSchema, environmentSchema, pageSchema, pageQuerySchema } from '@ganyx/contracts';
import type { Platform } from './platform';
import { idParams, input, responses, type ApiApp } from './http';

export function registerEnvironmentRoutes(app: ApiApp, platform: Platform) {
  app.openapi(createRoute({ method: 'get', path: '/v1/environments', operationId: 'listEnvironments', tags: ['Environments'], request: { query: pageQuerySchema }, responses: responses(pageSchema(environmentSchema)) }), c => c.json(platform.environments.page(c.get('auth').user.id, c.req.valid('query')), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/environments', operationId: 'createEnvironment', tags: ['Environments'], request: { body: input(createEnvironmentSchema) }, responses: responses(environmentSchema) }), c => c.json(platform.environments.create(c.get('auth').user.id, c.req.valid('json')), 201));
  app.openapi(createRoute({ method: 'get', path: '/v1/environments/{id}', operationId: 'getEnvironment', tags: ['Environments'], request: { params: idParams }, responses: responses(environmentSchema) }), c => c.json(platform.environments.get(c.get('auth').user.id, c.req.valid('param').id), 200));
  app.openapi(createRoute({ method: 'patch', path: '/v1/environments/{id}', operationId: 'updateEnvironment', tags: ['Environments'], request: { params: idParams, body: input(updateEnvironmentSchema) }, responses: responses(environmentSchema) }), c => c.json(platform.environments.update(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json')), 200));
  app.openapi(createRoute({ method: 'delete', path: '/v1/environments/{id}', operationId: 'deleteEnvironment', tags: ['Environments'], request: { params: idParams }, responses: { ...responses(environmentSchema), 204: { description: 'Environment deleted; old bindings cannot execute' } } }), c => { platform.environments.remove(c.get('auth').user.id, c.req.valid('param').id); return c.body(null, 204); });
  app.openapi(createRoute({ method: 'get', path: '/v1/environment-audit', operationId: 'listEnvironmentAudit', tags: ['Environments'], responses: responses(z.object({ items: z.array(z.object({ subjectId: z.string(), action: z.string(), revision: z.number(), createdAt: z.number() }).strict()) }).strict()) }), c => c.json({ items: platform.environments.audit(c.get('auth').user.id) as { subjectId: string; action: string; revision: number; createdAt: number }[] }, 200));
}
