import { createRoute, z } from '@hono/zod-openapi';
import { runArtifactSchema, runArtifactPreviewSchema } from '@ganyx/contracts';
import type { Platform } from './platform';
import { assertHistory } from './applications';
import { userHeader, idParams, responses, type ApiApp } from './http';

export function registerArtifactRoutes(app: ApiApp, platform: Platform) {
  const params = idParams.extend({ artifactId: z.string().uuid() });
  const owner = (auth: import('./auth').AuthContext, id: string,user?:string) => {
    const run = platform.runs.get(auth.user.id, id);
    assertHistory(auth.grant,run,user);
    return auth.user.id;
  };
  app.openapi(createRoute({ method: 'get', path: '/v1/runs/{id}/artifacts', operationId: 'listRunArtifacts', tags: ['Artifacts'],
    request: { params: idParams,headers:userHeader }, responses: responses(z.object({ items: z.array(runArtifactSchema).max(16) }).strict()) }), async c => {
    const id = c.req.valid('param').id;
    return c.json({ items: await platform.artifacts.list(owner(c.get('auth'), id,c.req.header('x-ganyx-user')), id) }, 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/runs/{id}/artifacts/{artifactId}', operationId: 'getRunArtifact', tags: ['Artifacts'],
    request: { params,headers:userHeader }, responses: responses(runArtifactSchema) }), async c => {
    const { id, artifactId } = c.req.valid('param');
    return c.json((await platform.artifacts.get(owner(c.get('auth'), id,c.req.header('x-ganyx-user')), id, artifactId)).artifact, 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/runs/{id}/artifacts/{artifactId}/preview', operationId: 'previewRunArtifact', tags: ['Artifacts'],
    request: { params,headers:userHeader }, responses: responses(runArtifactPreviewSchema) }), async c => {
    const { id, artifactId } = c.req.valid('param');
    return c.json(await platform.artifacts.preview(owner(c.get('auth'), id,c.req.header('x-ganyx-user')), id, artifactId), 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/runs/{id}/artifacts/{artifactId}/content', operationId: 'downloadRunArtifact', tags: ['Artifacts'],
    request: { params,headers:userHeader }, responses: { ...responses(runArtifactSchema), 200: { description: 'Raw bytes; attachment is enforced to prevent same-origin active content. Requires the same identity and Agent authorization as the Run.',
      content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } } } } }), async c => {
    const { id, artifactId } = c.req.valid('param'), record = await platform.artifacts.get(owner(c.get('auth'), id,c.req.header('x-ganyx-user')), id, artifactId);
    return c.body(new Uint8Array(Buffer.from(record.contentBase64, 'base64')), 200, {
      'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="artifact"; filename*=UTF-8''${encodeURIComponent(record.artifact.name).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      'content-security-policy': "default-src 'none'; sandbox",
    });
  });
  app.openapi(createRoute({ method: 'delete', path: '/v1/runs/{id}/artifacts/{artifactId}', operationId: 'deleteRunArtifact', tags: ['Artifacts'],
    request: { params,headers:userHeader }, responses: { ...responses(runArtifactSchema), 204: { description: 'Permanently delete your artifact without deleting other Runs or changing recorded tool results' } } }), async c => {
    const { id, artifactId } = c.req.valid('param');
    await platform.artifacts.delete(owner(c.get('auth'), id,c.req.header('x-ganyx-user')), id, artifactId);
    return c.body(null, 204);
  });
}
