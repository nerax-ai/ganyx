import { application } from './applications';
import { applicationInputSchema, applicationSchema, healthSchema, errorSchema, registerSchema, loginSchema, authResponseSchema, userSchema,
  createAgentSchema, updateAgentSchema, agentSchema, agentListSchema, agentRevisionSchema, publishAgentSchema,
  grantSchema, grantEntrySchema, revisionSummarySchema, nameSchema, createConnectionSchema, updateConnectionSchema, connectionSchema, createInstanceSchema, updateInstanceSchema, instanceSchema,
  createApiTokenSchema, apiTokenSchema, pageQuerySchema, managementPageQuerySchema, pageSchema } from '@ganyx/contracts';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import type { Platform } from './platform';
import type { AuthContext } from './auth';
import { agentForAuth, assertTokenAgent } from './auth';
import { ApiError, notFound } from './errors';
import { input, responses, idParams, type ApiApp } from './http';
import { registerRunRoutes } from './run-routes';
import { registerResourceRoutes } from './resource-routes';
import { registerExtensionHostRoutes } from './extension-host-routes';
import { registerChannelRoutes } from './channel-routes';
import { createWorkerApp } from './worker-routes';
import { registerArtifactRoutes } from './artifact-routes';
import { registerAdministrationRoutes } from './administration-routes';
import { registerEnvironmentRoutes } from './environment-routes';

export function createApp(platform?: Platform): ApiApp {
  const app = new OpenAPIHono<{ Variables: { auth: AuthContext } }>({ defaultHook(result, c) {
    if (!result.success) return c.json({ error: { code: 'invalid_request', message: 'Request parameters do not match the API contract' } }, 400);
  } });
  app.use(async (c, next) => {
    c.header('cache-control', 'no-store');
    c.header('x-content-type-options', 'nosniff');
    if (platform?.closing && !c.req.path.startsWith('/internal/workers/')) throw new ApiError('shutting_down', 503, 'The service is shutting down');
    await next();
  });
  app.get('/health', (c) => c.json(healthSchema.parse({ service: 'ganyx', status: 'ok', stage: platform ? 'platform' : 'foundation' })));
  app.notFound((c) => c.json(errorSchema.parse({ error: { code: 'not_found', message: 'Endpoint not found or not yet available' } }), 404));
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: { code: error.code, message: error.message } }, error.status);
    if (error instanceof HTTPException && error.status === 400) return c.json({ error: { code: 'invalid_request', message: 'Malformed request' } }, 400);
    return c.json(errorSchema.parse({ error: { code: 'internal_error', message: 'Request processing failed' } }), 500);
  });
  if (!platform) return app;
  if (platform.workers.enabled) {
    const workerApp = createWorkerApp(platform.workers);
    app.all('/internal/workers/*', c => {
      const url = new URL(c.req.url); url.pathname = url.pathname.slice('/internal/workers'.length);
      return workerApp.fetch(new Request(url, c.req.raw));
    });
  }

  const cookieName = platform.auth.origin.startsWith('https:') ? '__Host-ganyx_session' : 'ganyx_session';
  app.use('/v1/*', bodyLimit({ maxSize: 1_048_576, onError: c => c.json({ error: { code: 'request_too_large', message: 'Request exceeds the size limit' } }, 413) }));
  app.use('/v1/*', async (c, next) => {
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
    const origin = c.req.header('origin');
    if (unsafe && origin && origin !== platform.auth.origin) throw new ApiError('invalid_origin', 403, 'Request origin is not trusted');
    if (['/v1/auth/register', '/v1/auth/login'].includes(c.req.path)) return next();
    const authorization = c.req.header('authorization');
    const bearer = authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
    if (authorization && !bearer) throw new ApiError('unauthenticated', 401, 'Invalid authentication credentials');
    const token = bearer ?? getCookie(c, cookieName);
    if (!token) throw new ApiError('unauthenticated', 401, 'Sign in first');
    const auth = platform.auth.resolve(token, bearer ? 'bearer' : 'cookie');
    if (auth.grant) {
      const path = c.req.path, method = c.req.method;
      const scope = method === 'GET' && /^\/v1\/runs(?:\/[^/]+(?:\/events|\/artifacts(?:\/[^/]+(?:\/(?:preview|content))?)?)?)?$/.test(path) ? 'runs:read'
        : (method === 'POST' && /^\/v1\/runs(?:\/[^/]+\/cancel)?$/.test(path)) || (method === 'GET' && path === '/v1/decision-policy') ? 'runs:write'
        : method === 'GET' && /^\/v1\/sessions(?:\/[^/]+)?$/.test(path) ? 'runs:read'
        : method === 'GET' && /^\/v1\/agents(?:\/[^/]+(?:\/revisions(?:\/\d+)?)?)?$/.test(path) ? 'agents:read' : undefined;
      if (!scope || !auth.grant.scopes.includes(scope)) throw new ApiError('token_scope_denied', 403, 'Application token does not permit this operation');
    }
    if (unsafe && auth.method === 'cookie' && (origin !== platform.auth.origin || !platform.auth.validateCsrf(token, c.req.header('x-csrf-token') ?? ''))) {
      throw new ApiError('invalid_csrf', 403, 'Request lacks valid CSRF protection');
    }
    c.set('auth', auth);
    await next();
  });
  registerAdministrationRoutes(app,platform);
  // The Node adapter supplies the socket address. Forwarded headers never establish client identity.
  const clientIp = (env: unknown) => (env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress ?? 'local';

  app.openapi(createRoute({ method: 'post', path: '/v1/auth/register', operationId: 'register', tags: ['Auth'],
    security: [], request: { body: input(registerSchema) }, responses: responses(z.object({ user: userSchema }).strict()) }), async c => {
    const value = c.req.valid('json');
    const user = await platform.auth.register(value.username, value.password, clientIp(c.env));
    return c.json({ user }, 201);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/auth/login', operationId: 'login', tags: ['Auth'],
    security: [], request: { body: input(loginSchema) }, responses: responses(authResponseSchema) }), async c => {
    const value = c.req.valid('json');
    if (value.mode === 'cookie' && c.req.header('origin') !== platform.auth.origin) throw new ApiError('invalid_origin', 403, 'Browser login requires a same-origin request');
    const result = await platform.auth.login(value.username, value.password, clientIp(c.env));
    if (value.mode === 'token') return c.json(result, 200);
    setCookie(c, cookieName, result.token, { httpOnly: true, secure: cookieName.startsWith('__Host-'), sameSite: 'Strict', path: '/', maxAge: 8 * 3600 });
    return c.json({ user: result.user, platformTitle:platform.admin.settings().title, expiresAt: result.expiresAt, csrfToken: platform.auth.csrf(result.token) }, 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/auth/me', operationId: 'getCurrentUser', tags: ['Auth'], responses: responses(authResponseSchema) }), c => {
    const { user, token, method } = c.get('auth');
    return c.json({ user, platformTitle:platform.admin.settings().title, ...(method === 'cookie' ? { csrfToken: platform.auth.csrf(token) } : {}) }, 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/auth/logout', operationId: 'logout', tags: ['Auth'], responses: { 204: { description: 'Session revoked' }, 401: responses(errorSchema)[401], 403: responses(errorSchema)[403] } }), c => {
    const { token } = c.get('auth');
    platform.identity.revokeSession(token);
    deleteCookie(c, cookieName, { path: '/', secure: cookieName.startsWith('__Host-') });
    return c.body(null, 204);
  });

  app.openapi(createRoute({ method: 'get', path: '/v1/agents', operationId: 'listAgents', tags: ['Agents'],
    request: { query: managementPageQuerySchema.extend({ scope: z.enum(['mine', 'discover']).default('mine') }) }, responses: responses(agentListSchema) }), c => {
    const auth = c.get('auth'), page = platform.agents.page(auth.user.id, c.req.valid('query'), auth.grant?.agentIds);
    return c.json({ ...page, items: page.items.map(agent => agentForAuth(auth, agent)) }, 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/agents', operationId: 'createAgent', tags: ['Agents'],
    request: { body: input(createAgentSchema) }, responses: responses(agentSchema) }), c =>
    c.json(platform.agents.create(c.get('auth').user.id, c.req.valid('json')), 201));
  app.openapi(createRoute({ method: 'get', path: '/v1/agents/{id}', operationId: 'getAgent', tags: ['Agents'],
    request: { params: idParams }, responses: responses(agentSchema) }), c =>
    { const auth = c.get('auth'), id = c.req.valid('param').id; assertTokenAgent(auth, id); return c.json(agentForAuth(auth, platform.agents.get(auth.user.id, id)), 200); });
  app.openapi(createRoute({ method: 'patch', path: '/v1/agents/{id}', operationId: 'updateAgent', tags: ['Agents'],
    request: { params: idParams, body: input(updateAgentSchema) }, responses: responses(agentSchema) }), c =>
    c.json(platform.agents.update(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json')), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/agents/{id}/publish', operationId: 'publishAgent', tags: ['Agents'],
    request: { params: idParams, body: input(publishAgentSchema) }, responses: responses(agentRevisionSchema) }), c =>
    c.json(platform.agents.publish(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json').visibility), 201));
  app.openapi(createRoute({ method: 'get', path: '/v1/agents/{id}/revisions/{revision}', operationId: 'getAgentRevision', tags: ['Agents'],
    request: { params: idParams.extend({ revision: z.coerce.number().int().positive() }) }, responses: responses(agentRevisionSchema) }), c => {
    const { id, revision } = c.req.valid('param');
    assertTokenAgent(c.get('auth'), id);
    return c.json(platform.agents.revision(c.get('auth').user.id, id, revision), 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/agents/{id}/revisions', operationId: 'listAgentRevisions', tags: ['Agents'],
    request: { params: idParams, query: pageQuerySchema }, responses: responses(pageSchema(revisionSummarySchema)) }), c => {
    const auth = c.get('auth'), id = c.req.valid('param').id;
    assertTokenAgent(auth, id);
    return c.json(platform.agents.revisions(auth.user.id, id, c.req.valid('query')), 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/agents/{id}/copy', operationId: 'copyAgent', tags: ['Agents'],
    request: { params: idParams, body: input(z.object({ name: nameSchema }).strict()) }, responses: responses(agentSchema) }), c =>
    c.json(platform.agents.copy(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json').name), 201));
  app.openapi(createRoute({ method: 'put', path: '/v1/agents/{id}/grants', operationId: 'setAgentGrant', tags: ['Agents'],
    request: { params: idParams, body: input(grantSchema) }, responses: { 204: { description: 'Grant updated; empty actions revoke the grant' }, 403: responses(errorSchema)[403], 404: responses(errorSchema)[404] } }), c => {
    const value = c.req.valid('json');
    const auth = c.get('auth'), id = c.req.valid('param').id;
    platform.agents.require(auth.user.id, id, 'manage');
    const targetId = value.userId ?? platform.identity.findByUsername(value.username!)?.id;
    if (!targetId) throw notFound();
    platform.agents.grant(auth.user.id, id, targetId, value.actions);
    return c.body(null, 204);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/agents/{id}/grants', operationId: 'listAgentGrants', tags: ['Agents'],
    request: { params: idParams, query: pageQuerySchema }, responses: responses(pageSchema(grantEntrySchema)) }), c =>
    c.json(platform.agents.grants(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('query')), 200));

  app.openapi(createRoute({ method: 'get', path: '/v1/connections', operationId: 'listConnections', tags: ['Connections'],
    request: { query: pageQuerySchema }, responses: responses(pageSchema(connectionSchema)) }), c => c.json(platform.connections.page(c.get('auth').user.id, c.req.valid('query')), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/connections', operationId: 'createConnection', tags: ['Connections'],
    request: { body: input(createConnectionSchema) }, responses: responses(connectionSchema) }), c =>
    c.json(platform.connections.create(c.get('auth').user.id, c.req.valid('json')), 201));
  app.openapi(createRoute({ method: 'get', path: '/v1/connections/{id}', operationId: 'getConnection', tags: ['Connections'],
    request: { params: idParams }, responses: responses(connectionSchema) }), c =>
    c.json(platform.connections.get(c.get('auth').user.id, c.req.valid('param').id), 200));
  app.openapi(createRoute({ method: 'patch', path: '/v1/connections/{id}', operationId: 'updateConnection', tags: ['Connections'],
    request: { params: idParams, body: input(updateConnectionSchema) }, responses: responses(connectionSchema) }), c =>
    c.json(platform.connections.update(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json')), 200));

  app.openapi(createRoute({ method: 'get', path: '/v1/instances', operationId: 'listInstances', tags: ['Instances'],
    request: { query: managementPageQuerySchema.extend({ agentId: z.string().max(128).optional() }) }, responses: responses(pageSchema(instanceSchema)) }), c =>
    c.json(platform.instances.page(c.get('auth').user.id, c.req.valid('query')), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/instances', operationId: 'createInstance', tags: ['Instances'],
    request: { body: input(createInstanceSchema.omit({connectionId:true}).extend({connectionId:z.string().min(1).optional(),platformGroupRef:z.uuid().optional()})
      .refine(v=>!(v.connectionId&&v.platformGroupRef))) }, responses: responses(instanceSchema) }), async c => {
    const owner=c.get('auth').user.id,{platformGroupRef,...value}=c.req.valid('json');
    const connectionId=value.connectionId??(await platform.models.bind(owner,platformGroupRef)).id;
    return c.json(platform.instances.create(owner,{...value,connectionId}),201);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/instances/{id}', operationId: 'getInstance', tags: ['Instances'],
    request: { params: idParams }, responses: responses(instanceSchema) }), c =>
    c.json(platform.instances.get(c.get('auth').user.id, c.req.valid('param').id), 200));
  app.openapi(createRoute({ method: 'patch', path: '/v1/instances/{id}', operationId: 'updateInstance', tags: ['Instances'],
    request: { params: idParams, body: input(updateInstanceSchema.extend({platformGroupRef:z.uuid().optional()})) }, responses: responses(instanceSchema) }), async c => {
    const owner=c.get('auth').user.id,{platformGroupRef,...value}=c.req.valid('json');
    if(platformGroupRef&&value.connectionId)throw new ApiError('invalid_request',400,'Select only one model source');
    if(platformGroupRef)value.connectionId=(await platform.models.bind(owner,platformGroupRef)).id;
    return c.json(platform.instances.update(owner,c.req.valid('param').id,value),200);
  });

  app.openapi(createRoute({ method: 'get', path: '/v1/tokens', operationId: 'listApplicationTokens', tags: ['Tokens'],
    request: { query: pageQuerySchema.extend({ applicationId:z.string().uuid().optional() }) }, responses: responses(pageSchema(apiTokenSchema)) }), c => c.json(platform.tokens.page(c.get('auth').user.id, c.req.valid('query')), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/tokens', operationId: 'createApplicationToken', tags: ['Tokens'],
    request: { body: input(createApiTokenSchema) }, responses: responses(z.object({ token: z.string().describe('Returned only at creation; store securely'), item: apiTokenSchema }).strict()) }), c =>
    c.json(platform.tokens.create(c.get('auth').user.id, c.req.valid('json')), 201));
  app.openapi(createRoute({ method: 'delete', path: '/v1/tokens/{id}', operationId: 'revokeApplicationToken', tags: ['Tokens'],
    request: { params: idParams }, responses: { ...responses(apiTokenSchema), 204: { description: 'Application token revoked' } } }), c => {
    platform.tokens.revoke(c.get('auth').user.id, c.req.valid('param').id);
    return c.body(null, 204);
  });
  app.openapi(createRoute({method:'get',path:'/v1/applications',operationId:'listApplications',tags:['Applications'],
    request:{query:pageQuerySchema},responses:responses(pageSchema(applicationSchema))}),c=>
    c.json(platform.applications.page(c.get('auth').user.id,c.req.valid('query')),200));
  app.openapi(createRoute({method:'post',path:'/v1/applications',operationId:'createApplication',tags:['Applications'],
    request:{body:input(applicationInputSchema)},responses:responses(applicationSchema)}),c=>
    c.json(platform.applications.save(c.get('auth').user.id,c.req.valid('json')),201));
  app.openapi(createRoute({method:'get',path:'/v1/applications/{id}',operationId:'getApplication',tags:['Applications'],
    request:{params:idParams},responses:responses(applicationSchema)}),c=>
    c.json(application(platform.db,c.get('auth').user.id,c.req.valid('param').id),200));
  app.openapi(createRoute({method:'put',path:'/v1/applications/{id}',operationId:'updateApplication',tags:['Applications'],
    request:{params:idParams,body:input(applicationInputSchema)},responses:responses(applicationSchema)}),c=>
    c.json(platform.applications.save(c.get('auth').user.id,c.req.valid('json'),c.req.valid('param').id),200));
  registerRunRoutes(app, platform);
  registerArtifactRoutes(app, platform);
  registerResourceRoutes(app, platform);
  registerEnvironmentRoutes(app, platform);
  registerExtensionHostRoutes(app, platform);
  registerChannelRoutes(app, platform);
  app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', { type: 'http', scheme: 'bearer' });
  app.openAPIRegistry.registerComponent('securitySchemes', 'cookieAuth', { type: 'apiKey', in: 'cookie', name: cookieName });
  app.doc31('/openapi.json', { openapi: '3.1.0', info: { title: 'Ganyx API', version: '0.1.0-dev' }, security: [{ bearerAuth: [] }, { cookieAuth: [] }], servers: [{ url: platform.auth.origin }] });
  return app;
}
