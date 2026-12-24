import { createRoute, z } from '@hono/zod-openapi';
import { pageQuerySchema, pageSchema, registerSchema } from '@ganyx/contracts';
import { gatewayChangeSchema, gatewayViewSchema } from '@synax-ai/server';
import { type ApiApp, input, responses, idParams } from './http';
import type { Platform } from './platform';
import { ApiError, notFound } from './errors';

const settings = z.strictObject({
  title: z.string().trim().min(1).max(80),
  registrationEnabled: z.boolean(),
  defaultModel: z.uuid().nullable(),
});
const userPatch = z
  .strictObject({ role: z.enum(['user', 'admin']).optional(), enabled: z.boolean().optional() })
  .refine((item) => Object.keys(item).length > 0);
const user = z.strictObject({
  id: z.string(),
  username: z.string(),
  role: z.enum(['user', 'admin']),
  enabled: z.boolean(),
  createdAt: z.number(),
});
const overview = z.strictObject({
  mode: z.enum(['embedded', 'remote']),
  users: z.number(),
  activeUsers: z.number(),
  applications: z.number(),
  runs: z.array(z.strictObject({ status: z.string(), total: z.number() })),
});
const kind = z.enum(['agent', 'resource', 'application']);
const inventory = z.strictObject({
  runs: z.number().optional(),
  failures: z.number().optional(),
  id: z.string(),
  type: z.string(),
  name: z.string(),
  ownerId: z.string(),
  enabled: z.boolean(),
  createdAt: z.number(),
});
const audit = z.strictObject({
  id: z.string(),
  actorId: z.string(),
  action: z.string(),
  subject: z.string(),
  createdAt: z.number(),
});
const grants = z.array(z.strictObject({ userId: z.string(), username: z.string() }));
const ref = z.strictObject({ ref: z.uuid() });
const tags = ['Administration'];
const ack = z.strictObject({ ok: z.literal(true) });
const choice = z.strictObject({ id: z.string(), ref: z.uuid(), ready: z.boolean(), preferred: z.boolean() });
export function registerAdministrationRoutes(app: ApiApp, p: Platform) {
  app.use('/v1/admin/*', async (c, next) => {
    const auth = c.get('auth');
    if (auth.grant) throw new ApiError('admin_required', 403, 'Platform administrator permission required');
    p.admin.assert(auth.user.id);
    await next();
  });
  app.openapi(
    createRoute({
      method: 'get',
      path: '/v1/admin/overview',
      tags,
      operationId: 'getPlatformOverview',
      responses: responses(overview),
    }),
    (c) => c.json({ ...p.admin.summary(), mode: p.models.mode }, 200),
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/v1/admin/settings',
      tags,
      operationId: 'getPlatformSettings',
      responses: responses(settings),
    }),
    (c) => c.json(p.admin.settings(), 200),
  );
  app.openapi(
    createRoute({
      method: 'patch',
      path: '/v1/admin/settings',
      tags,
      operationId: 'updatePlatformSettings',
      request: { body: input(settings.partial()) },
      responses: responses(settings),
    }),
    async (c) => {
      const value = c.req.valid('json');
      if (value.defaultModel && !(await p.models.view()).groups.some((g) => g.ref === value.defaultModel))
        throw notFound();
      return c.json(p.admin.saveSettings(c.get('auth').user.id, value), 200);
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/v1/admin/users',
      tags,
      operationId: 'listPlatformUsers',
      request: { query: pageQuerySchema },
      responses: responses(pageSchema(user)),
    }),
    (c) => c.json(p.admin.users(c.req.valid('query')), 200),
  );
  app.openapi(
    createRoute({
      method: 'post',
      path: '/v1/admin/users',
      tags,
      operationId: 'createPlatformUser',
      request: { body: input(registerSchema) },
      responses: responses(user),
    }),
    async (c) => c.json(await p.admin.addUser(c.get('auth').user.id, c.req.valid('json')), 201),
  );
  app.openapi(
    createRoute({
      method: 'patch',
      path: '/v1/admin/users/{id}',
      tags,
      operationId: 'updatePlatformUser',
      request: { params: idParams, body: input(userPatch) },
      responses: responses(user),
    }),
    (c) => c.json(p.admin.changeUser(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json')), 200),
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/v1/admin/inventory/{kind}',
      tags,
      operationId: 'listPlatformInventory',
      request: { params: z.object({ kind }), query: pageQuerySchema },
      responses: responses(pageSchema(inventory)),
    }),
    (c) => c.json(p.admin.inventory(c.req.valid('param').kind, c.req.valid('query')), 200),
  );
  app.openapi(
    createRoute({
      method: 'patch',
      path: '/v1/admin/inventory/{kind}/{id}',
      tags,
      operationId: 'updatePlatformInventory',
      request: { params: idParams.extend({ kind }), body: input(z.strictObject({ enabled: z.boolean() })) },
      responses: responses(ack),
    }),
    (c) => {
      const { kind, id } = c.req.valid('param');
      p.admin.changeInventory(c.get('auth').user.id, kind, id, c.req.valid('json').enabled);
      return c.json({ ok: true as const }, 200);
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/v1/admin/audit',
      tags,
      operationId: 'listPlatformAudit',
      request: { query: pageQuerySchema },
      responses: responses(pageSchema(audit)),
    }),
    (c) => c.json(p.admin.audits(c.req.valid('query')), 200),
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/v1/admin/models',
      tags,
      operationId: 'getManagedModels',
      responses: responses(gatewayViewSchema),
    }),
    async (c) => c.json(await p.models.view(), 200),
  );
  app.openapi(
    createRoute({
      method: 'post',
      path: '/v1/admin/models',
      tags,
      operationId: 'changeManagedModels',
      request: { body: input(gatewayChangeSchema) },
      responses: responses(gatewayViewSchema),
    }),
    async (c) => c.json(await p.models.change(c.get('auth').user.id, c.req.valid('json')), 200),
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/v1/admin/models/{ref}/grants',
      tags,
      operationId: 'listManagedModelGrants',
      request: { params: ref },
      responses: responses(grants),
    }),
    (c) => c.json(p.models.grants(c.req.valid('param').ref), 200),
  );
  app.openapi(
    createRoute({
      method: 'put',
      path: '/v1/admin/models/{ref}/grants',
      tags,
      operationId: 'setManagedModelGrant',
      request: {
        params: ref,
        body: input(z.strictObject({ userId: z.string().min(1).max(128), enabled: z.boolean() })),
      },
      responses: responses(grants),
    }),
    async (c) => {
      const { userId, enabled } = c.req.valid('json');
      return c.json(await p.models.grant(c.get('auth').user.id, c.req.valid('param').ref, userId, enabled), 200);
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/v1/platform/models',
      tags: ['Models'],
      operationId: 'listAvailableModels',
      responses: responses(z.array(choice)),
    }),
    async (c) => c.json(await p.models.choices(c.get('auth').user.id), 200),
  );
}
