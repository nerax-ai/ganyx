import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi } from '../../apps/web/src/api';
import createClient from 'openapi-fetch';
import type { paths } from '../../apps/web/src/api.generated';
import { catalogToolChoices, selectCatalogTools } from '../../apps/web/src/tool-selection';

const catalog = [{ pluginId: '@example/ops', version: '1.0.0', name: 'ops', contributions: [
  { use: '@example/ops/read', type: 'agent.tool', sideEffects: 'read' as const },
  { use: '@example/ops/write', type: 'agent.tool', sideEffects: 'write' as const },
  { use: '@example/ops/ui', type: 'web.extension' },
] }];
test('catalog uses plugin human labels without changing tool identity, versions or effects', () => {
  const spec = catalog[0]!;
  const [choice] = catalogToolChoices([{ ...spec, contributions: [{ ...spec.contributions[1]!, tool: {
    name: 'write', sideEffects: 'write', inputSchema: {}, presentation: { title: 'Update status', description: 'Update the selected object status', warning: 'Changes business state' },
  } }] }]);
  assert.equal(choice!.label, 'Update status · 1.0.0');
  assert.equal(choice!.description, 'Update the selected object status');
  assert.equal(choice!.sideEffects, 'write');
  assert.equal(choice!.spec.contributions[0]!.use, '@example/ops/write');
  assert.equal(catalogToolChoices(catalog)[0]!.label, 'read · 1.0.0', 'old tools keep their raw-label fallback');
});
test('catalog checklist selects individual tools and reuses exact published resources on retry', async () => {
  const choices = catalogToolChoices(catalog); assert.equal(choices.length, 2);
  const calls: { path: string; body?: unknown }[] = [];
  let created = false, published = false;
  const spec = { kind: 'extension', pluginId: '@example/ops', version: '1.0.0', configuration: {}, contributions: [{ use: '@example/ops/write', options: {} }] };
  const resource = { id: 'resource-one', canManage: true, enabled: true, spec, publishedRevision: 0 };
  const api = createApi(() => {}, 'https://platform.example', async raw => {
    const req = raw as Request, path = new URL(req.url).pathname;
    calls.push({ path, ...(req.method === 'POST' ? { body: await req.json() } : {}) });
    let data;
    if (path === '/v1/resources' && req.method === 'GET') data = { items: created ? [{ ...resource, publishedRevision: published ? 1 : 0 }] : [] };
    else if (path === '/v1/resources' && req.method === 'POST') { created = true; data = resource; }
    else if (path.endsWith('/publish')) { published = true; data = { revision: 1, spec, revoked: false }; }
    else data = { spec, revoked: false, revision: 1 };
    return Response.json(data, { status: req.method === 'POST' ? 201 : 200 });
  });
  api.client = createClient<paths>({ baseUrl: 'https://platform.example', fetch: api.transport });
  const first = await selectCatalogTools(api, [choices[1]!]);
  assert.deepEqual(first, [{ id: 'resource-one', revision: 1 }]);
  const posted = calls.find(call => call.path === '/v1/resources' && call.body)!.body as { spec: unknown };
  assert.deepEqual(posted.spec, spec);
  assert.deepEqual(await selectCatalogTools(api, [choices[1]!]), first);
  assert.equal(calls.filter(call => call.path === '/v1/resources' && call.body).length, 1);
  assert.deepEqual(await selectCatalogTools(api, []), []);
});

test('tool selection refuses a concurrently changed publication instead of attaching unselected tools', async () => {
  const [choice] = catalogToolChoices(catalog);
  const changed = { ...choice!.spec, contributions: [{ use: '@example/ops/write', options: {} }] };
  const api = createApi(() => {}, 'https://platform.example', async raw => {
    const request = raw as Request;
    return Response.json(request.method === 'GET' ? { items: [] } : new URL(request.url).pathname.endsWith('/publish')
      ? { revision: 1, spec: changed, revoked: false } : { id: 'new-resource' });
  });
  api.client = createClient<paths>({ baseUrl: 'https://platform.example', fetch: api.transport });
  await assert.rejects(selectCatalogTools(api, [choice!]), /The tool resource changed during publication/);
});
