import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { runWorker } from './worker-client';

for (const phase of ['claim', 'start', 'heartbeat'] as const) test(`the Worker rejects malformed ${phase} replies without executing or acknowledging uncertain work`, { timeout: 3000 }, async () => {
  let calls = 0, completions = 0;
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 800);
  const job = { id: '10000000-0000-4000-8000-000000000000', action: 'inspect', input: {},
    scope: { ownerId: 'owner', sessionId: 'session', runId: 'run' }, fence: 1, leaseToken: 'a'.repeat(43), expiresAt: Date.now() + 500, leaseTtlMs: 500 };
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/claim')) return res.end(JSON.stringify(phase === 'claim' ? {} : { job }));
    if (req.url?.endsWith('/start')) return res.end(JSON.stringify(phase === 'start' ? {} : { expiresAt: Date.now() + 500 }));
    if (req.url?.endsWith('/heartbeat')) return res.end(JSON.stringify({ expiresAt: Date.now() + 500 }));
    completions++; res.statusCode = 204; res.end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  const worker = runWorker({ url: `http://127.0.0.1:${address.port}`, token: 'synthetic-worker-protocol-token-at-least-32-characters', signal: stop.signal, handlers: {
    async inspect(_input, context) {
      calls++;
      if (phase === 'heartbeat') {
        if (!context.signal.aborted) await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), { once: true }));
        context.signal.throwIfAborted();
      }
      stop.abort(); return {};
    },
  } });
  try {
    await assert.rejects(worker);
    assert.equal(calls, phase === 'heartbeat' ? 1 : 0);
    assert.equal(completions, 0);
  } finally {
    clearTimeout(timer); stop.abort(); await worker.catch(() => {});
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

for (const valid of [true, false]) test(`Worker waits for owned artifact uploads and validates their responses (${valid ? 'valid' : 'malformed'})`, { timeout: 3000 }, async () => {
  const stop = new AbortController(), uploads: boolean[] = [];
  let pending = false, outcome: string | undefined;
  const job = { id: '10000000-0000-4000-8000-000000000000', action: 'inspect', input: {}, scope: { ownerId: 'owner', sessionId: 'session', runId: 'run' },
    fence: 1, leaseToken: 'a'.repeat(43), expiresAt: Date.now() + 1000, leaseTtlMs: 1000 };
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/claim')) return res.end(JSON.stringify({ job }));
    if (req.url?.endsWith('/start')) return res.end(JSON.stringify({ expiresAt: Date.now() + 1000 }));
    if (req.url?.endsWith('/heartbeat')) return res.end(JSON.stringify({ expiresAt: Date.now() + 1000, cancelled: false }));
    if (req.url?.endsWith('/artifacts')) {
      pending = true; const body = JSON.parse(raw); uploads.push(body.fence === job.fence && body.leaseToken === job.leaseToken && !body.runId && !body.ownerId);
      await delay(60); pending = false;
      return res.end(JSON.stringify(valid ? { schemaVersion: 1, artifactId: '10000000-0000-4000-8000-000000000001', projectId: 'instance', sessionId: 'session', name: 'report.txt', mediaType: 'text/plain', size: 4, revision: 1, state: 'available', createdAt: Date.now(), updatedAt: Date.now(), source: { projectId: 'instance', sessionId: 'session', turnId: 'run' }, renderer: { kind: 'text', trust: 'untrusted', lineNavigation: true }, trust: 'untrusted' } : {}));
    }
    assert.equal(pending, false, 'completion must not overtake owned uploads');
    outcome = JSON.parse(raw).outcome; res.statusCode = 204; res.end(); stop.abort();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  const worker = runWorker({ url: `http://127.0.0.1:${address.port}`, token: 'synthetic-worker-protocol-token-at-least-32-characters', signal: stop.signal,
    handlers: { async inspect(_input, context) { void context.saveArtifact({ name: 'report.txt', mediaType: 'text/plain', contentBase64: Buffer.from('test').toString('base64') }); return { ok: true }; } } });
  try { await worker; assert.deepEqual(uploads, [true]); assert.equal(outcome, valid ? 'succeeded' : 'failed'); }
  finally { stop.abort(); await worker.catch(() => {}); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
