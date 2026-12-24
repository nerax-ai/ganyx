import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { streamSSE } from 'hono/streaming';
import { createApp } from './app';

test('Node adapter serves health and streams the first SSE event before completion', { timeout: 5_000 }, async (t) => {
  const app = createApp();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // Test-only route: the foundation does not yet expose an Agent event endpoint.
  app.get('/_test/events', (c) => streamSSE(c, async (stream) => {
    await stream.writeSSE({ id: '1', event: 'progress', data: 'first' });
    await gate;
    await stream.writeSSE({ id: '2', event: 'complete', data: 'second' });
  }));
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(async () => {
    release();
    if ('closeAllConnections' in server) server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const health = await fetch(`${url}/health`);
  assert.deepEqual(await health.json(), { service: 'ganyx', status: 'ok', stage: 'foundation' });
  const response = await fetch(`${url}/_test/events`, { signal: AbortSignal.timeout(3_000) });
  assert.match(response.headers.get('content-type')!, /text\/event-stream/);
  const reader = response.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /data: first/);
  assert.doesNotMatch(first, /second/);
  release();
  let remaining = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    remaining += new TextDecoder().decode(value);
  }
  assert.match(remaining, /data: second/);
});
