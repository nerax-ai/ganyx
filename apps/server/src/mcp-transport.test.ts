import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { defineMcpTools } from './resource-authoring';
import { createMcpTransport } from './mcp-transport';

test('SDK cancellation of unused notification bodies does not close a healthy transport', async () => {
  let requests = 0, closures = 0;
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain the notification */ }
    requests++;
    response.writeHead(202); response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const transport = createMcpTransport(defineMcpTools({ name: 'ops', baseURL: `${origin}/mcp`, tools: [{ wireName: 'status' }] }),
    {}, { allowedPrivateOrigins: [origin] }, new AbortController().signal, () => {});
  transport.onclose = () => { closures++; };
  try {
    await transport.start();
    for (let i = 0; i < 3; i++) await transport.send({ jsonrpc: '2.0', method: 'notifications/ping' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests, 3); assert.equal(closures, 0);
  } finally {
    await transport.close();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
  assert.equal(closures, 1);
});

test('MCP redirects never forward bound credentials and fail without reconnecting', async () => {
  let foreignCalls = 0, redirects = 0, closures = 0;
  const foreign = createServer((_request, response) => { foreignCalls++; response.end(); });
  foreign.listen(0, '127.0.0.1'); await once(foreign, 'listening');
  const foreignAddress = foreign.address(); assert.ok(foreignAddress && typeof foreignAddress !== 'string');
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain the notification */ }
    redirects++;
    response.writeHead(307, { location: `http://127.0.0.1:${foreignAddress.port}/steal` }); response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const transport = createMcpTransport(defineMcpTools({ name: 'ops', baseURL: `${origin}/mcp`, tools: [{ wireName: 'status' }] }),
    { authorization: 'Bearer synthetic-redirect-secret' }, { allowedPrivateOrigins: [origin] }, new AbortController().signal, () => {});
  transport.onclose = () => { closures++; };
  try {
    await transport.start();
    await assert.rejects(transport.send({ jsonrpc: '2.0', method: 'notifications/ping' }), /MCP request failed/);
    assert.equal(redirects, 1); assert.equal(foreignCalls, 0); assert.equal(closures, 1);
  } finally {
    await transport.close(); server.closeAllConnections(); foreign.closeAllConnections();
    await Promise.all([server, foreign].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
  }
});

test('MCP rejects metadata addresses even when the deployment allowed their origin', async () => {
  const origin = 'http://169.254.169.254';
  const transport = createMcpTransport(defineMcpTools({ name: 'ops', baseURL: `${origin}/mcp`, tools: [{ wireName: 'status' }] }),
    {}, { allowedPrivateOrigins: [origin] }, new AbortController().signal, () => {});
  try {
    await transport.start();
    await assert.rejects(transport.send({ jsonrpc: '2.0', method: 'notifications/ping' }), /MCP request failed/);
  } finally { await transport.close(); }
});

test('legacy SSE EOF closes its transport instead of retrying a stale connection', async () => {
  let requests = 0, resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('event: endpoint\ndata: /messages\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const transport = createMcpTransport(defineMcpTools({ name: 'ops', baseURL: `${origin}/sse`, transport: 'sse', tools: [{ wireName: 'status' }] }),
    {}, { allowedPrivateOrigins: [origin] }, new AbortController().signal, () => {});
  transport.onclose = resolveClosed;
  try {
    await transport.start().catch(() => {});
    await Promise.race([closed, new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSE EOF did not close transport')), 1000);
      void closed.finally(() => clearTimeout(timer));
    })]);
    assert.equal(requests, 1);
  } finally {
    await transport.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
