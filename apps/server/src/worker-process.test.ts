import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createProcessHandler } from './worker-process';
import { runWorker, WorkerCleanupError } from './worker-client';
import { createServer } from 'node:http';

const scope = { ownerId: 'owner', sessionId: 'session', runId: 'run' };
const context = () => ({ scope, signal: new AbortController().signal });
const jsonReader = `let raw=''; for await (const chunk of process.stdin) raw+=chunk; const request=JSON.parse(raw);`;

test('a trusted fixed CLI receives JSON on stdin, no inherited secrets or shell interpolation, and a private per-call workspace', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ganyx-process-test-')));
  process.env.GANYX_PROCESS_TEST_SECRET = 'synthetic-host-secret';
  try {
    const options = { file: process.execPath, args: ['--input-type=module', '-e', `${jsonReader} console.log(JSON.stringify({request,cwd:process.cwd(),secret:process.env.GANYX_PROCESS_TEST_SECRET??null,provided:process.env.SAFE_VALUE}));`], env: { SAFE_VALUE: 'fixed' }, workspaceRoot: root };
    const handler = createProcessHandler(options);
    options.args.push('not inherited'); options.env.SAFE_VALUE = 'mutated';
    const input = { prompt: '$(touch should-not-exist); `uname`', command: '/bin/sh' };
    const first = await handler(input, context()) as { request: unknown; cwd: string; secret: unknown; provided: string };
    const second = await handler(input, context()) as { cwd: string };
    assert.deepEqual(first.request, { input, scope }); assert.equal(first.secret, null); assert.equal(first.provided, 'fixed');
    assert.notEqual(first.cwd, second.cwd); assert.equal(first.cwd.startsWith(root + '/'), true);
    assert.deepEqual(await readdir(root), [], 'each call removes only its own private workspace after cleanup');
  } finally { delete process.env.GANYX_PROCESS_TEST_SECRET; await rm(root, { recursive: true, force: true }); }
});

test('a CLI rejects non-JSON output, nonzero exit and oversize output without exposing stderr', async () => {
  for (const [source, expected] of [
    [`${jsonReader} console.error('synthetic-private-error'); console.log('not JSON');`, /worker_process_invalid_output/],
    [`${jsonReader} console.error('synthetic-private-error'); process.exit(7);`, /worker_process_failed/],
    [`${jsonReader} process.stdout.write('x'.repeat(20000)); setInterval(()=>{},1000);`, /worker_process_output_limit/],
  ] as const) {
    const handler = createProcessHandler({ file: process.execPath, args: ['--input-type=module', '-e', source], maxOutputBytes: 4096 });
    await assert.rejects(handler({}, context()), error => error instanceof Error && expected.test(error.message) && !error.message.includes('synthetic-private-error'));
  }
});

test('a CLI validates operator options and never starts a pre-cancelled invocation', async () => {
  assert.throws(() => createProcessHandler({ file: 'node', args: [] }), /invalid_worker_process_options/);
  assert.throws(() => createProcessHandler({ file: process.execPath, timeoutMs: 0 }), /invalid_worker_process_options/);
  const stop = new AbortController(); stop.abort(new Error('already stopped'));
  await assert.rejects(createProcessHandler({ file: process.execPath, args: ['-e', 'process.exit(0)'] })({}, { scope, signal: stop.signal }), /already stopped/);
});

for (const failure of [false, true]) test(`external resource cleanup runs before removing the CLI workspace; uncertainty ${failure ? 'retains it' : 'does not retain it'}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-process-resource-'));
  let calls = 0, retained = '';
  const handler = createProcessHandler({ file: process.execPath, args: ['--input-type=module', '-e', `${jsonReader} console.log(JSON.stringify({ok:true}));`], workspaceRoot: root,
    async cleanupResources(cwd) {
      calls++; retained = cwd; assert.ok((await stat(cwd)).isDirectory());
      if (failure) throw new Error('synthetic daemon unavailable');
    },
  });
  try {
    if (failure) { await assert.rejects(handler({}, context()), WorkerCleanupError); assert.ok((await stat(retained)).isDirectory()); }
    else { assert.deepEqual(await handler({}, context()), { ok: true }); assert.deepEqual(await readdir(root), []); }
    assert.equal(calls, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const reason of ['cancel', 'timeout', 'parent-exit'] as const) test(`CLI ${reason} cleans its actual TERM-resistant descendants without killing unrelated processes`, { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-process-tree-')), pidFile = join(root, 'owned.json');
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const unrelatedExit = once(unrelated, 'exit'), stop = new AbortController();
  let pids: number[] = [];
  const alive = async (pid: number) => {
    try { const { stdout } = await promisify(execFile)('/bin/ps', ['-o', 'stat=', '-p', String(pid)]); return !!stdout.trim() && !stdout.trim().startsWith('Z'); }
    catch (error) { if ((error as { code?: number }).code === 1) return false; throw error; }
  };
  try {
    const program = `${jsonReader}
      const {spawn}=await import('node:child_process'); const {writeFileSync}=await import('node:fs');
      const child=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore'});
      await new Promise(resolve=>setTimeout(resolve,80)); writeFileSync(process.argv[1],JSON.stringify([process.pid,child.pid]));
      ${reason === 'parent-exit' ? 'console.log(JSON.stringify({ok:true}));process.exit(0);' : 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);'}
    `;
    const running = createProcessHandler({ file: process.execPath, args: ['--input-type=module', '-e', program, pidFile], timeoutMs: reason === 'timeout' ? 500 : 5000 })({}, { scope, signal: stop.signal });
    void running.catch(() => {});
    for (let n = 0; n < 150; n++) { try { pids = JSON.parse(await readFile(pidFile, 'utf8')); break; } catch { await delay(10); } }
    assert.equal(pids.length, 2);
    if (reason === 'cancel') stop.abort(new Error('stop owned command'));
    if (reason === 'parent-exit') assert.deepEqual(await running, { ok: true });
    else await assert.rejects(running, reason === 'cancel' ? /worker_process_cancelled/ : /worker_process_timeout/);
    for (const pid of pids) assert.equal(await alive(pid), false, `owned PID ${pid} still executes after handler settled`);
    assert.equal(await alive(unrelated.pid!), true);
  } finally {
    stop.abort();
    for (const pid of pids) if (await alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    unrelated.kill('SIGKILL'); await unrelatedExit; await rm(root, { recursive: true, force: true });
  }
});

for (const foreign of [false, true]) test(`a Worker never acknowledges uncertain cleanup from ${foreign ? 'a separately bundled' : 'the native'} trusted handler`, { timeout: 5000 }, async () => {
  let starts = 0, completes = 0;
  const token = 'synthetic-process-worker-token-with-at-least-32-characters', stop = new AbortController();
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/claim')) return res.end(JSON.stringify({ job: { id: '10000000-0000-4000-8000-000000000000', action: 'uncertain', input: {}, scope, fence: 1, leaseToken: 'a'.repeat(43), expiresAt: Date.now() + 1000, leaseTtlMs: 1000 } }));
    if (req.url?.endsWith('/start')) { starts++; return res.end(JSON.stringify({ expiresAt: Date.now() + 1000 })); }
    if (req.url?.endsWith('/complete')) { completes++; res.statusCode = 204; return res.end(); }
    res.end(JSON.stringify({ cancelled: false, expiresAt: Date.now() + 1000 }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  try {
    await assert.rejects(runWorker({ url: `http://127.0.0.1:${address.port}`, token, signal: stop.signal, handlers: {
      async uncertain() { stop.abort(); throw foreign ? Object.assign(new Error('worker_cleanup_uncertain'), { code: 'worker_cleanup_uncertain' }) : new WorkerCleanupError(); },
    } }), /worker_cleanup_uncertain/);
    assert.equal(starts, 1); assert.equal(completes, 0);
  } finally { stop.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
