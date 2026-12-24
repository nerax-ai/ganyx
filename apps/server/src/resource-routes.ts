import { createRoute, z } from '@hono/zod-openapi';
import { createResourceSchema, updateResourceSchema, resourceSchema, resourceRevisionSchema, createToolConnectionSchema, updateToolConnectionSchema,
  toolConnectionSchema, publishAgentSchema, pageQuerySchema, pageSchema, pluginFilesSchema, pluginInspectionSchema, extensionCatalogSchema } from '@ganyx/contracts';
import type { Platform } from './platform';
import { input, responses, idParams, type ApiApp } from './http';
import { inspectPluginFiles } from './plugin-resources';

export function registerResourceRoutes(app: ApiApp, platform: Platform) {
  app.openapi(createRoute({ method: 'delete', path: '/v1/tool-connections/{id}', operationId: 'deleteToolConnection', tags: ['ToolConnections'],
    request: { params: idParams }, responses: { ...responses(toolConnectionSchema), 204: { description: 'Connection deleted' } } }), c => { platform.toolConnections.remove(c.get('auth').user.id, c.req.valid('param').id); return c.body(null, 204); });
  app.openapi(createRoute({ method: 'get', path: '/v1/extensions', operationId: 'listExtensions', tags: ['Resources'],
    responses: responses(extensionCatalogSchema) }), c => c.json(extensionCatalogSchema.parse({ items: platform.extensions.list() }), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/plugins/inspect', operationId: 'inspectPlugin', tags: ['Resources'],
    request: { body: input(z.object({ files: pluginFilesSchema }).strict()) }, responses: responses(pluginInspectionSchema) }), async c =>
    c.json(await inspectPluginFiles(c.req.valid('json').files), 200));
  const revisionParams = idParams.extend({ revision: z.coerce.number().int().positive() });
  app.openapi(createRoute({ method: 'get', path: '/v1/resources', operationId: 'listResources', tags: ['Resources'],
    request: { query: pageQuerySchema.extend({ scope: z.enum(['mine', 'discover']).default('mine') }) }, responses: responses(pageSchema(resourceSchema)) }), c =>
    c.json(platform.resources.page(c.get('auth').user.id, c.req.valid('query')), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/resources', operationId: 'createResource', tags: ['Resources'],
    request: { body: input(createResourceSchema) }, responses: responses(resourceSchema) }), async c =>
    c.json(await platform.resources.create(c.get('auth').user.id, c.req.valid('json')), 201));
  app.openapi(createRoute({ method: 'get', path: '/v1/resources/{id}', operationId: 'getResource', tags: ['Resources'],
    request: { params: idParams }, responses: responses(resourceSchema) }), c =>
    c.json(platform.resources.get(c.get('auth').user.id, c.req.valid('param').id), 200));
  app.openapi(createRoute({ method: 'patch', path: '/v1/resources/{id}', operationId: 'updateResource', tags: ['Resources'],
    request: { params: idParams, body: input(updateResourceSchema) }, responses: responses(resourceSchema) }), async c =>
    c.json(await platform.resources.update(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json')), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/resources/{id}/validate', operationId: 'validateResource', tags: ['Resources'],
    request: { params: idParams }, responses: responses(z.object({ valid: z.literal(true), tools: z.array(z.string()) }).strict()) }), async c =>
    c.json(await platform.resources.validate(c.get('auth').user.id, c.req.valid('param').id), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/resources/{id}/publish', operationId: 'publishResource', tags: ['Resources'],
    request: { params: idParams, body: input(publishAgentSchema) }, responses: responses(resourceRevisionSchema) }), async c =>
    c.json(await platform.resources.publish(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json').visibility), 201));
  app.openapi(createRoute({ method: 'post', path: '/v1/resources/{id}/rollback', operationId: 'rollbackResource', tags: ['Resources'],
    request: { params: idParams, body: input(z.object({ revision: z.number().int().positive() }).strict()) }, responses: responses(resourceRevisionSchema) }), async c =>
    c.json(await platform.resources.rollback(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json').revision), 201));
  app.openapi(createRoute({ method: 'get', path: '/v1/resources/{id}/revisions', operationId: 'listResourceRevisions', tags: ['Resources'],
    request: { params: idParams, query: pageQuerySchema }, responses: responses(pageSchema(resourceRevisionSchema)) }), c =>
    c.json(platform.resources.revisions(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('query')), 200));
  app.openapi(createRoute({ method: 'get', path: '/v1/resources/{id}/revisions/{revision}', operationId: 'getResourceRevision', tags: ['Resources'],
    request: { params: revisionParams }, responses: responses(resourceRevisionSchema) }), c =>
    c.json(platform.resources.revision(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('param').revision), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/resources/{id}/revisions/{revision}/revoke', operationId: 'revokeResourceRevision', tags: ['Resources'],
    request: { params: revisionParams }, responses: responses(resourceRevisionSchema) }), c =>
    c.json(platform.resources.revoke(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('param').revision), 200));
  const grant = z.object({ userId: z.string(), username: z.string() }).strict();
  app.openapi(createRoute({ method: 'get', path: '/v1/resources/{id}/grants', operationId: 'listResourceGrants', tags: ['Resources'],
    request: { params: idParams, query: pageQuerySchema }, responses: responses(pageSchema(grant)) }), c =>
    c.json(platform.resources.grants(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('query')), 200));
  app.openapi(createRoute({ method: 'put', path: '/v1/resources/{id}/grants', operationId: 'setResourceGrant', tags: ['Resources'],
    request: { params: idParams, body: input(z.object({ userId: z.string().min(1).max(128), allowed: z.boolean() }).strict()) },
    responses: { ...responses(resourceSchema), 204: { description: 'Resource use authorization updated' } } }), c => {
    const value = c.req.valid('json');
    platform.resources.grant(c.get('auth').user.id, c.req.valid('param').id, value.userId, value.allowed);
    return c.body(null, 204);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/tool-connections', operationId: 'listToolConnections', tags: ['ToolConnections'],
    request: { query: pageQuerySchema }, responses: responses(pageSchema(toolConnectionSchema)) }), c =>
    c.json(platform.toolConnections.page(c.get('auth').user.id, c.req.valid('query')), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/tool-connections', operationId: 'createToolConnection', tags: ['ToolConnections'],
    request: { body: input(createToolConnectionSchema) }, responses: responses(toolConnectionSchema) }), c =>
    c.json(platform.toolConnections.create(c.get('auth').user.id, c.req.valid('json')), 201));
  app.openapi(createRoute({ method: 'get', path: '/v1/tool-connections/{id}', operationId: 'getToolConnection', tags: ['ToolConnections'],
    request: { params: idParams }, responses: responses(toolConnectionSchema) }), c =>
    c.json(platform.toolConnections.get(c.get('auth').user.id, c.req.valid('param').id), 200));
  app.openapi(createRoute({ method: 'patch', path: '/v1/tool-connections/{id}', operationId: 'updateToolConnection', tags: ['ToolConnections'],
    request: { params: idParams, body: input(updateToolConnectionSchema) }, responses: responses(toolConnectionSchema) }), c =>
    c.json(platform.toolConnections.update(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json')), 200));
}
