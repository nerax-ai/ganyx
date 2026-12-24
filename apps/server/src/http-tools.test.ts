import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHttpTool } from './http-tools';
import { defineHttpTool } from './resource-authoring';
import { noopLogger } from '@nerax-ai/logger';

test('HTTP config and author API normalize identically, pin egress, bind credentials, validate input/output and redact results', async () => {
  const calls: { url: string; authorization?: string }[] = [];
  const server = createServer((req, res) => {
    calls.push({ url: req.url!, authorization: req.headers.authorization });
    if (req.url?.includes('redirect')) { res.writeHead(302, { location: '/forbidden' }); res.end(); return; }
    if (req.url?.includes('large')) { res.end('x'.repeat(4000)); return; }
    if (req.url?.includes('invalid')) { res.end('{"status":false}'); return; }
    if (req.url?.includes('slow')) return;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'healthy', echo: 'synthetic-tool-key', authorization: req.headers.authorization }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const spec = defineHttpTool({ name: 'status', description: 'Read status', baseURL: origin + '/api', path: 'status', credentialRequired: true,
    inputSchema: { type: 'object', properties: { namespace: { type: 'string' } }, required: ['namespace'], additionalProperties: false },
    outputSchema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] } });
  const resource = { resourceId: 'fixture', revision: 1, name: 'status', description: '', createdAt: Date.now(), digest: '0'.repeat(64), revoked: false,
    spec, binding: { id: 'connection', origin, revision: 1, headers: { authorization: 'Bearer synthetic-tool-key' } } };
  const controller = new AbortController();
  const context = { sessionId: 'session', toolCallId: 'call', workingDirectory: '/', logger: noopLogger, signal: controller.signal };
  let admitted = true;
  const make = (override: Partial<typeof spec> = {}) => createHttpTool({ ...resource, spec: { ...spec, ...override } }, { allowedPrivateOrigins: [origin] }, () => { if (!admitted) throw new Error('revoked'); });
  try {
    assert.equal(make().name, 'status');
    assert.equal((await make().execute({ namespace: 'dev ops' }, context)).success, true);
    assert.deepEqual(calls, [{ url: '/api/status?namespace=dev+ops', authorization: 'Bearer synthetic-tool-key' }]);
    const output = await make().execute({ namespace: 'dev' }, context);
    assert.ok(!JSON.stringify(output).includes('synthetic-tool-key'), 'raw Bearer token must not enter model tool results');
    assert.equal((await make().execute({ url: 'http://169.254.169.254' }, context)).success, false);
    assert.equal(calls.length, 2, 'invalid input cannot reach upstream');
    assert.equal((await make({ path: 'redirect' }).execute({ namespace: 'dev' }, context)).success, false);
    assert.ok(!calls.some(call => call.url === '/forbidden'));
    assert.equal((await make({ path: 'large', maxResponseBytes: 256 }).execute({ namespace: 'dev' }, context)).success, false);
    assert.equal((await make({ path: 'invalid' }).execute({ namespace: 'dev' }, context)).success, false);
    const started = performance.now();
    assert.equal((await make({ path: 'slow', timeoutMs: 100 }).execute({ namespace: 'dev' }, context)).success, false);
    assert.ok(performance.now() - started < 1500, 'non-responsive upstream must honor tool deadline');
    assert.equal((await createHttpTool(resource, {}, () => {}).execute({ namespace: 'dev' }, context)).success, false, 'private endpoint requires deployer permission');
    admitted = false;
    const count = calls.length;
    assert.equal((await make().execute({ namespace: 'dev' }, context)).success, false);
    assert.equal(calls.length, count);
    admitted = true;
    controller.abort();
    assert.equal((await make().execute({ namespace: 'dev' }, context)).success, false);
    assert.equal(calls.length, count);
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
