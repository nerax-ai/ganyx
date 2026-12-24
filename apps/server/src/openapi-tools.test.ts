import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { noopLogger } from '@nerax-ai/logger';
import { compileOpenApiTools } from './openapi-tools';
import { defineOpenApiTools } from './resource-authoring';
import { createHttpTool } from './http-tools';
import { createPlatform } from './platform';

const document = () => ({ openapi: '3.0.3', info: { title: 'Example', version: '1' },
  components: { schemas: { Status: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] } },
    securitySchemes: { api: { type: 'http', scheme: 'bearer' } } },
  security: [{ api: [] }],
  paths: { '/services/{service}': {
    parameters: [{ in: 'path', name: 'service', required: true, schema: { type: 'string', minLength: 1 } }],
    get: { operationId: 'getStatus', summary: 'Read status', parameters: [{ in: 'query', name: 'tags', schema: { type: 'array', items: { type: 'string' } } }],
      responses: { '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/Status' } } } } } },
    post: { operationId: 'updateStatus', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Status' } } } },
      responses: { '204': { description: 'No content' } } },
  } },
});

test('OpenAPI config and author API compile selected operations, inline local schemas and publish immutable resource versions', async () => {
  const spec = defineOpenApiTools({ name: 'service', baseURL: 'https://service.example/v1', document: document(), operations: [{ operationId: 'getStatus' }] });
  const compiled = compileOpenApiTools(spec);
  assert.deepEqual(compiled.map(tool => tool.spec.name), ['service_get_status']);
  assert.equal(compiled[0]!.spec.credentialRequired, true);
  assert.equal(compiled[0]!.spec.sideEffects, 'read');
  assert.ok(!JSON.stringify(compiled).includes('$ref'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(4) });
  try {
    const owner = await p.identity.createUser('owner', 'openapi-test-password');
    const resource = await p.resources.create(owner.id, { name: 'service', spec });
    assert.deepEqual(await p.resources.validate(owner.id, resource.id), { valid: true, tools: ['service_get_status'] });
    const revision = await p.resources.publish(owner.id, resource.id, 'private');
    assert.deepEqual(revision.spec, spec);
    assert.equal(p.resources.resolve(owner.id, [{ id: resource.id, revision: 1 }], {}, { requireBindings: false })[0]!.spec.kind, 'openapi');
    assert.throws(() => p.resources.resolve(owner.id, [{ id: resource.id, revision: 1 }], {}), { code: 'resource_binding_required' });
  } finally { await p.close(); }
});

test('OpenAPI calls use the same pinned HTTP transport with typed path/query/body and per-status response validation', async () => {
  const calls: { url: string; method: string; body: string; key?: string }[] = [];
  const server = createServer((req, res) => { void (async () => {
    let body = ''; for await (const chunk of req) body += chunk;
    calls.push({ url: req.url!, method: req.method!, body, key: req.headers.authorization });
    if (req.url === '/text/') { res.end(req.headers.accept === 'text/plain' ? 'healthy' : 'wrong accept'); return; }
    if (req.method === 'POST') { res.writeHead(204); res.end(); }
    else { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ status: 'healthy', echo: 'synthetic-openapi-key' })); }
  })().catch(error => res.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const spec = defineOpenApiTools({ name: 'service', baseURL: origin + '/v1', document: document(), operations: [{ operationId: 'getStatus' }, { operationId: 'updateStatus', name: 'update_status' }] });
  const resource = { resourceId: 'fixture', revision: 1, name: 'service', description: '', createdAt: Date.now(), digest: '0'.repeat(64), revoked: false,
    binding: { id: 'key', origin, revision: 1, headers: { authorization: 'Bearer synthetic-openapi-key' } } };
  const context = { sessionId: 'session', toolCallId: 'call', workingDirectory: '/', logger: noopLogger, signal: new AbortController().signal };
  try {
    const [read, write] = compileOpenApiTools(spec).map(operation => createHttpTool({ ...resource, spec: operation.spec }, { allowedPrivateOrigins: [origin] }, () => {}, operation.request));
    const result = await read!.execute({ path: { service: 'api gateway' }, query: { tags: ['dev', 'ops'] } }, context);
    assert.equal(result.success, true);
    assert.deepEqual(calls[0], { url: '/v1/services/api%20gateway?tags=dev&tags=ops', method: 'GET', body: '', key: 'Bearer synthetic-openapi-key' });
    assert.ok(!JSON.stringify(result).includes('synthetic-openapi-key'));
    for (const service of ['..', '../admin', 'a/b', 'a\\b']) assert.equal((await read!.execute({ path: { service } }, context)).success, false);
    assert.equal((await read!.execute({ path: { service: 'api' }, query: { unknown: 'x' } }, context)).success, false);
    assert.equal(calls.length, 1);
    assert.equal(write!.sideEffects, 'write');
    assert.deepEqual(await write!.execute({ path: { service: 'api' }, body: { status: 'ready' } }, context), { success: true, output: null });
    assert.equal(calls[1]!.body, '{"status":"ready"}');
    const [text] = compileOpenApiTools(defineOpenApiTools({ name: 'text', baseURL: origin + '/text', operations: [{ operationId: 'text' }],
      document: { openapi: '3.1.0', paths: { '/': { get: { operationId: 'text', responses: { '200': { description: 'Text', content: { 'text/plain': { schema: { type: 'string' } } } } } } } } } }));
    assert.deepEqual(await createHttpTool({ ...resource, spec: text!.spec }, { allowedPrivateOrigins: [origin] }, () => {}, text!.request).execute({}, context), { success: true, output: 'healthy' });
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test('unsupported OpenAPI constructs fail before execution rather than broadening operations or fetching references', () => {
  const make = (doc: unknown = document(), operations: unknown = [{ operationId: 'getStatus' }]) => defineOpenApiTools({ name: 'service', baseURL: 'https://service.example/v1', document: doc as ReturnType<typeof document>, operations: operations as { operationId: string }[] });
  assert.throws(() => compileOpenApiTools(make(document(), [{ operationId: 'missing' }])));
  const external = document(); external.components.schemas.Status = { $ref: 'https://evil.example/schema' } as never;
  assert.throws(() => compileOpenApiTools(make(external)), { code: 'unsupported_openapi' });
  const recursive = document(); recursive.components.schemas.Status = { $ref: '#/components/schemas/Status' } as never;
  assert.throws(() => compileOpenApiTools(make(recursive)), { code: 'unsupported_openapi' });
  const header = document(); header.paths['/services/{service}'].get.parameters = [{ in: 'header', name: 'Authorization', schema: { type: 'string' } }] as never;
  assert.throws(() => compileOpenApiTools(make(header)), { code: 'unsupported_openapi' });
  assert.throws(() => compileOpenApiTools(make(document(), [{ operationId: 'getStatus', name: 'duplicate' }, { operationId: 'updateStatus', name: 'duplicate' }])));
  const queryKey = document(); queryKey.components.securitySchemes.api = { type: 'apiKey', in: 'query', name: 'api_key' } as never;
  assert.throws(() => compileOpenApiTools(make(queryKey)), { code: 'unsupported_openapi' });
});
