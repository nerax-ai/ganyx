import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, stat, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { startActionDockerScope } from './action-docker';
import { WorkerCleanupError } from './worker-client';
import { createActionsHandler } from './worker-actions';
import { mkdir, readdir, readFile } from 'node:fs/promises';

type Resource = { Id: string; Name: string; Labels: Record<string, string> };
const labelKey = 'io.ganyx.actions.scope';
async function daemonFixture() {
  const root = await mkdtemp(join(tmpdir(), 'gdf-')), socketPath = join(root, 'd.sock');
  const resources = { containers: new Map<string, Resource>(), networks: new Map<string, Resource>(), volumes: new Map<string, Resource>(), images: new Map<string, Resource>() };
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  let sequence = 0;
  const control = { delayCreate: undefined as undefined | Promise<void>, createSeen: () => {}, disconnectCreate: false, failDelete: false, lieDelete: false, failList: false, volumeWarning: false,
    delayWaitHeaders: undefined as undefined | Promise<void>, waitForStart: undefined as undefined | Promise<void>, startContainer: () => {} };
  const upgrades = new Set<import('node:stream').Duplex>();
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://docker'), route = url.pathname.replace(/^\/v\d+\.\d+/, '');
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      calls.push({ method: req.method!, path: route + url.search, body });
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (route === '/_ping') return res.end('OK');
      if (route === '/version') return send(200, { ApiVersion: '1.47' });
      if (/^\/containers\/[^/]+\/wait$/.test(route) && req.method === 'POST') {
        await control.delayWaitHeaders;
        res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders();
        await control.waitForStart; return res.end('{"StatusCode":0}');
      }
      if (/^\/containers\/[^/]+\/start$/.test(route) && req.method === 'POST') {
        control.startContainer(); res.writeHead(204).end(); return;
      }
      const create = route.match(/^\/(containers|networks|volumes)\/create$/);
      if (create && req.method === 'POST') {
        control.createSeen(); await control.delayCreate;
        const kind = create[1] as 'containers' | 'networks' | 'volumes', id = (++sequence).toString(16).padStart(64, '0');
        const name = String(body.Name ?? url.searchParams.get('name') ?? id);
        const resource = { Id: id, Name: name, Labels: body.Labels as Record<string, string> ?? {} };
        resources[kind].set(kind === 'volumes' ? name : id, resource);
        if (control.disconnectCreate) return res.destroy();
        return send(201, kind === 'volumes' ? resource : { Id: id, Warnings: [] });
      }
      if (route === '/build' && req.method === 'POST') {
        const labels = JSON.parse(url.searchParams.get('labels') ?? '{}') as Record<string, string>;
        const id = `sha256:${(++sequence).toString(16).padStart(64, '0')}`;
        resources.images.set(id, { Id: id, Name: id, Labels: labels });
        return res.end(JSON.stringify({ aux: { ID: id } }) + '\n');
      }
      const listing = route.match(/^\/(containers|networks|volumes|images)(?:\/json)?$/);
      if (listing && req.method === 'GET') {
        if (control.failList) return send(503, { message: 'fixture private error' });
        const kind = listing[1] as keyof typeof resources;
        const filters = JSON.parse(url.searchParams.get('filters') ?? '{}') as { label?: string[] };
        const selected = [...resources[kind].values()].filter(value => (filters.label ?? []).every(label => {
          const at = label.indexOf('='); return value.Labels[label.slice(0, at)] === label.slice(at + 1);
        }));
        return send(200, kind === 'volumes' ? { Volumes: selected.length ? selected : null, Warnings: control.volumeWarning ? ['fixture incomplete volume listing'] : null } : selected);
      }
      const target = route.match(/^\/(containers|networks|volumes|images)\/([^/]+)(?:\/json)?$/);
      if (target) {
        const kind = target[1] as keyof typeof resources, name = decodeURIComponent(target[2]!);
        const value = [...resources[kind].values()].find(resource => resource.Id === name || resource.Name === name);
        if (!value) return send(404, { message: 'not found' });
        if (req.method === 'GET') return send(200, { ...value, Config: { Labels: value.Labels } });
        if (req.method === 'DELETE') {
          if (control.failDelete) return send(500, { message: 'fixture private error' });
          if (!control.lieDelete) resources[kind].delete(kind === 'volumes' ? value.Name : value.Id);
          return send(200, {});
        }
      }
      send(404, { message: 'fixture unsupported' });
    } catch { if (!res.destroyed) res.writeHead(500).end(); }
  });
  server.on('upgrade', (_req, socket) => {
    upgrades.add(socket); socket.once('close', () => upgrades.delete(socket)); socket.on('error', () => {});
    socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n'); socket.on('data', value => socket.write(value));
  });
  server.listen(socketPath); await once(server, 'listening');
  return { root, socketPath, resources, calls, control, async close() {
    for (const socket of upgrades) socket.destroy();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  } };
}

function call(socketPath: string, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request({ socketPath, method, path, agent: false, headers: { 'content-type': 'application/json' } }, async res => {
      let raw = ''; for await (const chunk of res) raw += chunk;
      resolve({ status: res.statusCode!, text: raw });
    });
    req.once('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('a private Docker scope labels resources and removes only its own immutable IDs, retaining shared images', async () => {
  const fixture = await daemonFixture();
  const foreign = { Id: 'a'.repeat(64), Name: 'foreign', Labels: { [labelKey]: 'someone-else' } };
  for (const kind of ['containers', 'networks', 'images'] as const) fixture.resources[kind].set(foreign.Id, foreign);
  fixture.resources.volumes.set(foreign.Name, foreign);
  const scope = await startActionDockerScope({ socketPath: fixture.socketPath });
  try {
    assert.equal((await stat(scope.directory)).mode & 0o777, 0o700);
    assert.equal((await stat(scope.socketPath)).mode & 0o777, 0o600);
    assert.equal(scope.environment.DOCKER_HOST, `unix://${scope.socketPath}`);
    assert.equal(scope.environment.DOCKER_BUILDKIT, '0');
    for (const kind of ['containers', 'networks', 'volumes']) {
      assert.equal((await call(scope.socketPath, 'POST', `/v1.47/${kind}/create`, { Name: 'owned', Labels: { author: 'fixture', [labelKey]: 'spoofed' } })).status, 201);
    }
    assert.equal((await call(scope.socketPath, 'POST', '/v1.47/build', {})).status, 200);
    const labels = fixture.calls.filter(value => value.path.includes('/create')).map(value => value.body.Labels as Record<string, string>);
    assert.ok(labels.every(value => value.author === 'fixture' && value[labelKey] === scope.id));
    const build = fixture.calls.find(value => value.path.startsWith('/build?'))!;
    assert.equal(new URL(build.path, 'http://docker').searchParams.get('forcerm'), '1');
    assert.equal((await call(scope.socketPath, 'DELETE', `/v1.47/containers/${foreign.Id}?force=1`)).status, 403);
    await Promise.all([scope.close(), scope.close()]);
    for (const kind of ['containers', 'networks', 'images'] as const) assert.deepEqual([...fixture.resources[kind].keys()], [foreign.Id]);
    assert.deepEqual([...fixture.resources.volumes.keys()], [foreign.Name]);
    const removals = fixture.calls.filter(value => value.method === 'DELETE');
    assert.equal(removals.length, 4);
    assert.ok(removals.every(value => !value.path.includes(foreign.Id) && !value.path.includes('/containers/owned') && !value.path.includes('/networks/owned')));
    assert.ok(removals.some(value => value.path.includes('v=1')), 'container deletion also removes anonymous volumes');
    await assert.rejects(stat(scope.directory), { code: 'ENOENT' });
  } finally { await scope.close().catch(() => {}); await fixture.close(); }
});

test('explicit container removal also removes anonymous volumes before the container loses its ownership record', async () => {
  const fixture = await daemonFixture(), scope = await startActionDockerScope({ socketPath: fixture.socketPath });
  try {
    for (const query of ['force=1', 'force=1&v=0']) {
      assert.equal((await call(scope.socketPath, 'POST', '/containers/create?name=service', { Image: 'approved' })).status, 201);
      assert.equal((await call(scope.socketPath, 'DELETE', `/containers/service?${query}`)).status, 200);
      const removal = fixture.calls.filter(value => value.method === 'DELETE').at(-1)!;
      const url = new URL(removal.path, 'http://docker');
      assert.equal(url.searchParams.get('force'), '1');
      assert.equal(url.searchParams.get('v'), '1', 'an early CLI removal must not leave unlabelled anonymous volumes behind');
    }
    await scope.close();
  } finally { await scope.close().catch(() => {}); await fixture.close(); }
});

test('a daemon volume listing warning does not prove that all owned volumes are gone', async () => {
  const fixture = await daemonFixture(), scope = await startActionDockerScope({ socketPath: fixture.socketPath });
  try { fixture.control.volumeWarning = true; await assert.rejects(scope.close(), WorkerCleanupError); }
  finally { await scope.close().catch(() => {}); await fixture.close(); await rm(scope.directory, { recursive: true, force: true }); }
});

test('a fixed Docker launcher keeps the scope when the legacy build path discards environment, and never uses host Docker credentials', async () => {
  const fixture = await daemonFixture(), executable = join(fixture.root, 'approved-docker');
  await writeFile(executable, `#!${process.execPath}\nconsole.log(JSON.stringify({args:process.argv.slice(2),host:process.env.DOCKER_HOST,context:process.env.DOCKER_CONTEXT??null,config:process.env.DOCKER_CONFIG,buildkit:process.env.DOCKER_BUILDKIT}));\n`, { mode: 0o700 });
  const scope = await startActionDockerScope({ socketPath: fixture.socketPath, executable, toolPath: '/usr/bin:/bin' });
  try {
    const { stdout } = await promisify(execFile)('docker', ['build', '-f', 'Dockerfile', '.'], { env: { PATH: scope.environment.PATH, DOCKER_HOST: 'tcp://unapproved:2375', DOCKER_CONTEXT: 'foreign', DOCKER_CONFIG: '/private/foreign' } });
    const result = JSON.parse(stdout);
    assert.deepEqual(result.args, ['build', '-f', 'Dockerfile', '.']);
    assert.equal(result.host, `unix://${scope.socketPath}`); assert.equal(result.context, null); assert.equal(result.buildkit, '0');
    assert.equal(result.config, join(scope.directory, 'config'));
    assert.equal((await stat(result.config)).mode & 0o777, 0o700);
  } finally { await scope.close(); await fixture.close(); }
});

for (const reason of ['confirmed', 'uncertain', 'cancel'] as const) test(`the Actions adapter composes its process, Docker resources and runtime HTTP cleanup (${reason}, protocol fixture)`, async () => {
  const fixture = await daemonFixture(), root = fixture.root, executable = join(root, 'approved-docker');
  const bundle = join(root, 'bundle'), cache = join(root, 'cache'), workspaces = join(root, 'workspaces'), engine = join(root, 'engine.mjs'), transportFile = join(root, 'transport.json');
  await mkdir(bundle); await mkdir(cache, { mode: 0o700 }); await mkdir(workspaces);
  const image = 'fixture@sha256:' + 'f'.repeat(64);
  await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ jobs: { test: { container: image, services: { cache: { image } }, steps: [{ run: 'fixed operator command' }] } } }));
  await writeFile(executable, `#!${process.execPath}\nconst http=require('node:http');require('node:fs').writeFileSync(${JSON.stringify(transportFile)},JSON.stringify({socketPath:process.env.DOCKER_HOST.slice(7)}));const req=http.request({socketPath:process.env.DOCKER_HOST.slice(7),path:'/containers/create',method:'POST'},res=>{res.resume();res.once('end',()=>{if(res.statusCode!==201)process.exitCode=3;else console.log('created')})});req.once('error',()=>{process.exitCode=4});req.end('{}');\n`, { mode: 0o700 });
  await writeFile(engine, `import {execFile} from 'node:child_process';import {promisify} from 'node:util';
export const parseActionWorkflowDocument=JSON.parse;export const expandReusableWorkflowsForExecution=async value=>value;
export const resolvePlatformRuntimeActionHandler=()=>({handlerKind:'unknown'});
export async function executeWorkflowSetupSteps(options){
if(!options.environment.DOCKER_HOST?.startsWith('unix://')||!options.environment.GANYX_INPUT_FILE.startsWith(options.workdir+'/'))throw new Error('bad mapping');
const {stdout}=await promisify(execFile)('docker',['build'],{env:{PATH:process.env.PATH}});
return [{index:1,status:'completed',outputs:{stepOutputs:{proof:stdout.trim()}}}];}
export const executeWorkflowPostSteps=async()=>[];
`);
  const stop = new AbortController();
  const context = { scope: { ownerId: 'owner', sessionId: 'session', runId: 'run' }, signal: stop.signal, async saveArtifact() { throw new Error('no upload'); } };
  const options = { runtimeFile: process.execPath, engineFile: engine, bundleRoot: bundle, workflowFile: 'workflow.json', cacheDirectory: cache,
    namespace: 'docker-fixture', workspaceRoot: workspaces, env: { PATH: process.env.PATH! },
    docker: { socketPath: fixture.socketPath, executable, runtimeServiceHost: '127.0.0.1' } };
  let release: (() => void) | undefined;
  try {
    fixture.control.failDelete = reason === 'uncertain';
    const handler = createActionsHandler(options);
    if (reason === 'cancel') {
      fixture.control.delayCreate = new Promise<void>(resolve => { release = resolve; });
      const seen = new Promise<void>(resolve => { fixture.control.createSeen = resolve; });
      let settled = false;
      const running = handler({}, context).finally(() => { settled = true; }); void running.catch(() => {});
      await seen; stop.abort();
      // Admission closes only after its process group is confirmed stopped; the daemon create is still held.
      assert.equal(settled, false); release!();
      await assert.rejects(running, /worker_process_cancelled/); assert.equal(fixture.resources.containers.size, 0);
      assert.deepEqual(await readdir(workspaces), []);
    } else if (reason === 'uncertain') {
      await assert.rejects(handler({}, context), WorkerCleanupError);
      assert.equal((await readdir(workspaces)).length, 1, 'mounted workspace remains when daemon cleanup is uncertain');
    } else {
      const result = await handler({}, context) as { steps: { outputs: { proof: string } }[] };
      assert.equal(result.steps[0]!.outputs.proof, 'created');
      assert.equal(fixture.resources.containers.size, 0); assert.deepEqual(await readdir(workspaces), []);
    }
    const created = fixture.calls.find(value => value.path === '/containers/create')!;
    const label = (created.body.Labels as Record<string, string>)[labelKey]!; assert.match(label, /^[a-f0-9-]{36}$/);
    if (reason !== 'cancel') await assert.rejects(createActionsHandler({ ...options, docker: undefined })({}, context), /worker_process_failed/);
  } finally {
    release?.();
    try {
      const transport = JSON.parse(await readFile(transportFile, 'utf8')), directory = dirname(transport.socketPath);
      const diagnostic = JSON.parse(await readFile(join(directory, 'scope.json'), 'utf8'));
      assert.ok(basename(directory).startsWith('gxd-') && fixture.calls.some(value => (value.body.Labels as Record<string, string> | undefined)?.[labelKey] === diagnostic.id));
      await rm(directory, { recursive: true, force: true });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await fixture.close();
  }
});

test('the actual legacy engine routes Dockerfile builds, Docker actions, job containers and services through the scoped protocol (not a real daemon)',
  { skip: !process.env.GANYX_LEGACY_ACTIONS_MODULE, timeout: 30_000 }, async () => {
    const fixture = await daemonFixture(), bundle = join(fixture.root, 'bundle'), cache = join(fixture.root, 'cache'), executable = join(fixture.root, 'docker-client-fixture');
    await mkdir(join(bundle, 'actions/probe'), { recursive: true }); await mkdir(cache, { mode: 0o700 });
    const image = 'fixture@sha256:' + 'f'.repeat(64);
    await writeFile(join(bundle, 'actions/probe/action.yml'), 'name: probe\nruns:\n  using: docker\n  image: Dockerfile\n');
    await writeFile(join(bundle, 'actions/probe/Dockerfile'), 'FROM scratch\n');
    await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ jobs: { test: { container: image, services: { cache: { image } },
      steps: [{ uses: './actions/probe' }, { run: 'fixed command' }] } } }));
    await writeFile(executable, `#!${process.execPath}
const http=require('node:http'),fs=require('node:fs'),args=process.argv.slice(2);
function api(method,path,body){return new Promise((resolve,reject)=>{const req=http.request({socketPath:process.env.DOCKER_HOST.slice(7),method,path},res=>{let raw='';res.on('data',value=>raw+=value);res.on('end',()=>res.statusCode<300?resolve(raw?JSON.parse(raw):{}):reject(new Error('fixture_http_'+res.statusCode)))});req.once('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));})}
async function main(){
if(args[0]==='build'){await api('POST','/build',{});return;}
if(args[0]==='network'){if(args[1]==='create'){console.log((await api('POST','/networks/create',{Name:args.at(-1)})).Id);}else await api('DELETE','/networks/'+args.at(-1));return;}
if(args[0]==='rm'){await api('DELETE','/containers/'+args.at(-1)+'?force=1&v=1');return;}
if(args[0]!=='run')throw new Error('unsupported fixture client command');
const index=args.indexOf('--name'),name=index<0?'':args[index+1];
const container=await api('POST','/containers/create'+(name?'?name='+name:''),{});
const mount=args.find(value=>value.startsWith('type=bind,')&&value.endsWith('dst=/agent-output'));
if(mount&&process.env.GITHUB_OUTPUT){const source=mount.split(',').find(value=>value.startsWith('src=')).slice(4);const target=process.env.GITHUB_OUTPUT.replace('/agent-output',source);fs.appendFileSync(target,'proof=docker-protocol-fixture\\n');}
if(args.includes('--rm'))await api('DELETE','/containers/'+container.Id+'?force=1&v=1');
console.log(container.Id);
}
main().catch(()=>{process.exitCode=3});
`, { mode: 0o700 });
    try {
      const handler = createActionsHandler({ runtimeFile: resolve(process.env.GANYX_ACTIONS_RUNTIME!), engineFile: resolve(process.env.GANYX_LEGACY_ACTIONS_MODULE!),
        bundleRoot: bundle, workflowFile: 'workflow.json', cacheDirectory: cache, namespace: 'real-engine-docker-protocol', env: { PATH: process.env.PATH! },
        docker: { socketPath: fixture.socketPath, executable, runtimeServiceHost: '127.0.0.1' } });
      const result = await handler({}, { scope: { ownerId: 'owner', sessionId: 'session', runId: 'run' }, signal: new AbortController().signal,
        async saveArtifact() { throw new Error('no upload expected'); } }) as { steps: { status: string; outputs: { proof?: string } }[] };
      assert.equal(result.steps.length, 2); assert.ok(result.steps.every(step => step.status === 'completed'));
      assert.ok(result.steps.every(step => step.outputs.proof === 'docker-protocol-fixture'));
      assert.ok(fixture.calls.some(call => call.path.startsWith('/build?')));
      assert.ok(fixture.calls.some(call => call.path === '/networks/create'));
      assert.equal(fixture.calls.filter(call => call.path.startsWith('/containers/create')).length, 3);
      for (const values of Object.values(fixture.resources)) assert.equal(values.size, 0);
    } finally { await fixture.close(); }
  });

test('a still-in-flight create deadline cannot be treated as a clean empty daemon', { timeout: 5000 }, async () => {
  const fixture = await daemonFixture();
  let release!: () => void, seen!: () => void;
  fixture.control.delayCreate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { seen = resolve; }); fixture.control.createSeen = seen;
  const scope = await startActionDockerScope({ socketPath: fixture.socketPath, requestTimeoutMs: 1000, cleanupTimeoutMs: 50 });
  const creating = call(scope.socketPath, 'POST', '/containers/create', {}).catch(() => undefined);
  try {
    await started; await assert.rejects(scope.close(), WorkerCleanupError);
    assert.ok((await stat(scope.directory)).isDirectory());
    release(); await creating;
  } finally { release(); await creating; await fixture.close(); await rm(scope.directory, { recursive: true, force: true }); }
});

test('closing admission drains a daemon create even after the Docker CLI disconnects, then removes the late container', async () => {
  const fixture = await daemonFixture();
  let release!: () => void, created!: () => void;
  fixture.control.delayCreate = new Promise<void>(resolve => { release = resolve; });
  const seen = new Promise<void>(resolve => { created = resolve; }); fixture.control.createSeen = created;
  const scope = await startActionDockerScope({ socketPath: fixture.socketPath });
  let requestError: Promise<unknown> | undefined;
  try {
    const cli = request({ socketPath: scope.socketPath, path: '/v1.47/containers/create', method: 'POST', agent: false });
    requestError = once(cli, 'error'); cli.end('{}'); await seen; cli.destroy(); await requestError;
    let closed = false;
    const closing = scope.close().then(() => { closed = true; });
    assert.equal((await call(scope.socketPath, 'POST', '/containers/create', {})).status, 503);
    assert.equal(closed, false);
    release(); await closing;
    assert.equal(fixture.resources.containers.size, 0, 'late daemon result is not lost with its CLI');
  } finally { release(); await scope.close().catch(() => {}); await fixture.close(); }
});

for (const failure of ['disconnectCreate', 'failDelete', 'lieDelete', 'failList'] as const) test(`Docker ${failure} is cleanup uncertainty, not a successful Worker acknowledgement`, async () => {
  const fixture = await daemonFixture(), scope = await startActionDockerScope({ socketPath: fixture.socketPath, requestTimeoutMs: 200 });
  try {
    if (failure === 'disconnectCreate') fixture.control.disconnectCreate = true;
    const response = await call(scope.socketPath, 'POST', '/containers/create', {});
    assert.equal(response.status, failure === 'disconnectCreate' ? 502 : 201);
    if (failure === 'disconnectCreate') assert.equal((await call(scope.socketPath, 'POST', '/containers/create', {})).status, 503);
    fixture.control[failure] = true;
    await assert.rejects(scope.close(), WorkerCleanupError);
    await assert.rejects(scope.close(), WorkerCleanupError);
    assert.ok((await stat(scope.directory)).isDirectory(), 'private diagnostic scope is retained on uncertain cleanup');
  } finally { await scope.close().catch(() => {}); await fixture.close(); await rm(scope.directory, { recursive: true, force: true }); }
});

test('Docker admission is deployment-only, digest-pinned and cannot restore the nested legacy Agent runtime', async () => {
  const fixture = await daemonFixture(), policy = join(fixture.root, 'policy.json'), pinned = 'docker://fixture@sha256:' + 'b'.repeat(64);
  const { createActionSources } = await import(new URL('../../../deploy/legacy-actions-sources.mjs', import.meta.url).href);
  const engine = { resolvePlatformRuntimeActionHandler: (value: { uses?: string }) => ({ handlerKind: value.uses === 'agent-platform/codex-review@v1' ? 'runtime' : 'unknown' }) };
  try {
    const disabled = await createActionSources(engine, fixture.root);
    assert.throws(() => disabled.check({ jobs: { a: { container: 'fixture@sha256:' + 'b'.repeat(64) } } }), /unsupported_action/);
    await writeFile(policy, JSON.stringify({ allowedActions: [pinned] }));
    await assert.rejects(createActionSources(engine, fixture.root, policy), /invalid_action_sources/);
    const enabled = await createActionSources(engine, fixture.root, policy, true);
    enabled.check({ steps: [{ uses: pinned }] }); enabled.check({ runs: { using: 'docker', image: 'Dockerfile' } });
    for (const value of [
      { steps: [{ uses: 'docker://fixture:latest' }] }, { container: 'fixture:latest' },
      { services: { cache: { image: 'fixture:latest' } } }, { runs: { using: 'docker', image: '../Dockerfile' } },
      { runs: { using: 'docker', image: 'docker://fixture:latest' } }, { steps: [{ uses: 'agent-platform/codex-review@v1' }] },
    ]) assert.throws(() => enabled.check(value), /unsupported_action/);
  } finally { await fixture.close(); }
});

test('two concurrent Docker scopes do not remove each other and unsupported global mutations never reach the daemon', async () => {
  const fixture = await daemonFixture(), a = await startActionDockerScope({ socketPath: fixture.socketPath }), b = await startActionDockerScope({ socketPath: fixture.socketPath });
  try {
    assert.notEqual(a.id, b.id);
    await Promise.all([a, b].map(scope => call(scope.socketPath, 'POST', '/containers/create', {})));
    await Promise.all([a, b].map(scope => call(scope.socketPath, 'POST', '/volumes/create', { Name: 'same-cache-name' })));
    assert.equal(fixture.resources.volumes.size, 2, 'the same workflow volume name is private to its invocation');
    for (const route of ['/containers/prune', '/volumes/prune', '/images/prune', '/networks/prune', '/system/prune', '/build/prune']) {
      assert.equal((await call(a.socketPath, 'POST', route, {})).status, 403);
    }
    await a.close();
    assert.equal(fixture.resources.containers.size, 1);
    assert.equal(fixture.resources.volumes.size, 1);
    assert.equal([...fixture.resources.containers.values()][0]!.Labels[labelKey], b.id);
    await b.close(); assert.equal(fixture.resources.containers.size, 0);
    assert.ok(fixture.calls.every(value => !value.path.includes('/prune')));
  } finally { await Promise.allSettled([a.close(), b.close()]); await fixture.close(); }
});

test('container-created named volumes are scoped before daemon creation, rather than leaking unlabelled volumes or borrowing another user cache', async () => {
  const fixture = await daemonFixture(), scope = await startActionDockerScope({ socketPath: fixture.socketPath });
  fixture.resources.volumes.set('cache', { Id: 'f'.repeat(64), Name: 'cache', Labels: { [labelKey]: 'foreign' } });
  try {
    const result = await call(scope.socketPath, 'POST', '/containers/create', { HostConfig: {
      Binds: ['cache:/cache', '/operator/approved:/host'], Mounts: [{ Type: 'volume', Source: 'second', Target: '/second' }],
    } });
    assert.equal(result.status, 201);
    assert.equal(fixture.resources.volumes.size, 3);
    const create = fixture.calls.find(value => value.path === '/containers/create')!;
    const host = create.body.HostConfig as { Binds: string[]; Mounts: { Source: string }[] };
    assert.equal(host.Binds[0], `ganyx-${scope.id}-cache:/cache`);
    assert.equal(host.Binds[1], '/operator/approved:/host');
    assert.equal(host.Mounts[0]!.Source, `ganyx-${scope.id}-second`);
    await scope.close(); assert.deepEqual([...fixture.resources.volumes.keys()], ['cache']);
  } finally { await scope.close().catch(() => {}); await fixture.close(); }
});

test('concurrent Dockerfile builds with the same legacy tag cannot switch each other\'s execution image', async () => {
  const fixture = await daemonFixture(), a = await startActionDockerScope({ socketPath: fixture.socketPath }), b = await startActionDockerScope({ socketPath: fixture.socketPath });
  try {
    for (const scope of [a, b]) {
      assert.equal((await call(scope.socketPath, 'POST', '/build?t=legacy-same-tag', {})).status, 200);
      assert.equal((await call(scope.socketPath, 'POST', '/containers/create', { Image: 'legacy-same-tag' })).status, 201);
    }
    const builds = fixture.calls.filter(value => value.path.startsWith('/build?')).map(value => new URL(value.path, 'http://docker').searchParams.get('t'));
    assert.notEqual(builds[0], builds[1]); assert.ok(builds.every(value => value !== 'legacy-same-tag'));
    assert.deepEqual(fixture.calls.filter(value => value.path === '/containers/create').map(value => value.body.Image), builds);
  } finally { await Promise.allSettled([a.close(), b.close()]); await fixture.close(); }
});

test('identical container and service network names stay private to each invocation, including later name-based references', async () => {
  const fixture = await daemonFixture(), a = await startActionDockerScope({ socketPath: fixture.socketPath }), b = await startActionDockerScope({ socketPath: fixture.socketPath });
  try {
    for (const scope of [a, b]) {
      assert.equal((await call(scope.socketPath, 'POST', '/networks/create', { Name: 'services' })).status, 201);
      assert.equal((await call(scope.socketPath, 'POST', '/containers/create?name=database', {
        HostConfig: { NetworkMode: 'services' }, NetworkingConfig: { EndpointsConfig: { services: { Aliases: ['database'] } } },
      })).status, 201);
      const network = fixture.calls.filter(value => value.path === '/networks/create').at(-1)!;
      const container = fixture.calls.filter(value => value.path.startsWith('/containers/create')).at(-1)!;
      assert.equal(network.body.Name, `ganyx-${scope.id}-services`);
      assert.equal(new URL(container.path, 'http://docker').searchParams.get('name'), `ganyx-${scope.id}-database`);
      assert.equal((container.body.HostConfig as { NetworkMode: string }).NetworkMode, network.body.Name);
      assert.deepEqual((container.body.NetworkingConfig as { EndpointsConfig: unknown }).EndpointsConfig, {
        [String(network.body.Name)]: { Aliases: ['database'] },
      });
      assert.equal((await call(scope.socketPath, 'GET', '/containers/database/json')).status, 200);
      assert.equal((await call(scope.socketPath, 'GET', '/networks/services')).status, 200);
    }
    const foreign = [...fixture.resources.networks.values()].find(value => value.Labels[labelKey] === b.id)!;
    const before = fixture.calls.filter(value => value.path.startsWith('/containers/create')).length;
    assert.equal((await call(a.socketPath, 'POST', '/containers/create', { HostConfig: { NetworkMode: foreign.Id } })).status, 403);
    assert.equal((await call(a.socketPath, 'POST', '/containers/create', { NetworkingConfig: { EndpointsConfig: { [foreign.Name]: {} } } })).status, 403);
    assert.equal(fixture.calls.filter(value => value.path.startsWith('/containers/create')).length, before);
    await a.close(); assert.equal(fixture.resources.containers.size, 1); assert.equal(fixture.resources.networks.size, 1);
  } finally { await Promise.allSettled([a.close(), b.close()]); await fixture.close(); }
});

test('private network aliases precede built-in modes and container-mode references cannot borrow a foreign invocation', async () => {
  const fixture = await daemonFixture(), a = await startActionDockerScope({ socketPath: fixture.socketPath }), b = await startActionDockerScope({ socketPath: fixture.socketPath });
  try {
    await call(a.socketPath, 'POST', '/networks/create', { Name: 'bridge' });
    await call(a.socketPath, 'POST', '/containers/create?name=helper', {});
    assert.equal((await call(a.socketPath, 'POST', '/containers/create', {
      HostConfig: { NetworkMode: 'bridge' }, NetworkingConfig: { EndpointsConfig: { bridge: { Aliases: ['helper'] } } },
    })).status, 201);
    const configured = fixture.calls.filter(value => value.path.startsWith('/containers/create')).at(-1)!.body;
    assert.equal((configured.HostConfig as { NetworkMode: string }).NetworkMode, `ganyx-${a.id}-bridge`);
    assert.deepEqual(Object.keys((configured.NetworkingConfig as { EndpointsConfig: object }).EndpointsConfig), [`ganyx-${a.id}-bridge`]);
    assert.equal((await call(a.socketPath, 'POST', '/containers/create', { HostConfig: { NetworkMode: 'container:helper' } })).status, 201);
    assert.equal((fixture.calls.at(-1)!.body.HostConfig as { NetworkMode: string }).NetworkMode, `container:ganyx-${a.id}-helper`);
    const foreign = JSON.parse((await call(b.socketPath, 'POST', '/containers/create?name=helper', {})).text).Id as string;
    assert.equal((await call(a.socketPath, 'POST', '/containers/create', { HostConfig: { NetworkMode: `container:${foreign}` } })).status, 403);
    assert.equal((await call(b.socketPath, 'POST', '/containers/create', { HostConfig: { NetworkMode: 'bridge' }, NetworkingConfig: null })).status, 201);
    assert.equal((fixture.calls.at(-1)!.body.HostConfig as { NetworkMode: string }).NetworkMode, 'bridge');
    assert.equal((await call(a.socketPath, 'POST', '/containers/create', {
      NetworkingConfig: { EndpointsConfig: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`network-${i}`, {}])) },
    })).status, 413);
  } finally { await Promise.allSettled([a.close(), b.close()]); await fixture.close(); }
});

test('Docker attach upgrades preserve the raw duplex stream and are closed before scope acknowledgement', { timeout: 5000 }, async () => {
  const fixture = await daemonFixture(), scope = await startActionDockerScope({ socketPath: fixture.socketPath });
  let stream: import('node:stream').Duplex | undefined;
  try {
    const response = await call(scope.socketPath, 'POST', '/containers/foreign/attach', {});
    assert.equal(response.status, 403);
    const result = await call(scope.socketPath, 'POST', '/containers/create', {}), { Id: id } = JSON.parse(result.text) as { Id: string };
    const req = request({ socketPath: scope.socketPath, path: `/v1.47/containers/${id}/attach?stream=1`, method: 'POST', agent: false,
      headers: { connection: 'Upgrade', upgrade: 'tcp' } });
    const upgraded = once(req, 'upgrade'); req.end();
    const [, socket] = await upgraded; stream = socket as import('node:stream').Duplex;
    const received = once(stream, 'data'); stream.write('docker-raw-fixture');
    assert.equal((await received)[0].toString(), 'docker-raw-fixture');
    const closed = once(stream, 'close'); await scope.close(); await closed;
    assert.equal(fixture.resources.containers.size, 0);
  } finally {
    stream?.destroy(); await scope.close().catch(() => {}); await fixture.close();
  }
});

test('Docker wait headers are forwarded before the body so the CLI can start a newly created container', { timeout: 5000 }, async () => {
  const fixture = await daemonFixture(), scope = await startActionDockerScope({ socketPath: fixture.socketPath });
  let release!: () => void, waiting: ReturnType<typeof request> | undefined;
  fixture.control.waitForStart = new Promise<void>(resolve => { release = resolve; });
  fixture.control.startContainer = release;
  try {
    const { Id: id } = JSON.parse((await call(scope.socketPath, 'POST', '/containers/create', {})).text) as { Id: string };
    const headers = new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      waiting = request({ socketPath: scope.socketPath, path: `/containers/${id}/wait?condition=next-exit`, method: 'POST', agent: false }, resolve);
      waiting.once('error', reject);
      waiting.setTimeout(300, () => waiting!.destroy(new Error('Docker wait headers must arrive before container start')));
      waiting.end();
    });
    const response = await headers;
    assert.equal(response.statusCode, 200);
    assert.equal((await call(scope.socketPath, 'POST', `/containers/${id}/start`)).status, 204);
    let raw = ''; for await (const chunk of response) raw += chunk;
    assert.deepEqual(JSON.parse(raw), { StatusCode: 0 });
  } finally { release(); waiting?.destroy(); await scope.close(); await fixture.close(); }
});

test('a confirmed Docker wait survives the ordinary request deadline until the container exits', { timeout: 5000 }, async () => {
  const fixture = await daemonFixture(), scope = await startActionDockerScope({ socketPath: fixture.socketPath, requestTimeoutMs: 100 });
  let release!: () => void, waiting: ReturnType<typeof request> | undefined;
  fixture.control.waitForStart = new Promise<void>(resolve => { release = resolve; });
  try {
    const { Id: id } = JSON.parse((await call(scope.socketPath, 'POST', '/containers/create', {})).text) as { Id: string };
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      waiting = request({ socketPath: scope.socketPath, path: `/v1.47/containers/${id}/wait?condition=not-running`, method: 'POST', agent: false }, resolve);
      waiting.once('error', reject); waiting.end();
    });
    const body = (async () => { let raw = ''; for await (const chunk of response) raw += chunk; return raw; })();
    await delay(250);
    release();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(await body), { StatusCode: 0 }, 'a wait response must not be replaced by the ordinary timeout error');
  } finally { release(); waiting?.destroy(); await scope.close(); await fixture.close(); }
});

test('Docker wait still has a deadline until the daemon confirms it', { timeout: 5000 }, async () => {
  const fixture = await daemonFixture(), scope = await startActionDockerScope({ socketPath: fixture.socketPath, requestTimeoutMs: 100 });
  let release!: () => void;
  fixture.control.delayWaitHeaders = new Promise<void>(resolve => { release = resolve; });
  try {
    const { Id: id } = JSON.parse((await call(scope.socketPath, 'POST', '/containers/create', {})).text) as { Id: string };
    const response = await call(scope.socketPath, 'POST', `/containers/${id}/wait`);
    assert.equal(response.status, 502);
    assert.deepEqual(JSON.parse(response.text), { error: 'action_docker_unavailable' });
  } finally { release(); await scope.close(); await fixture.close(); }
});

test('closing a scope terminates a confirmed pending Docker wait before removing its container', { timeout: 5000 }, async () => {
  const fixture = await daemonFixture(), scope = await startActionDockerScope({ socketPath: fixture.socketPath, requestTimeoutMs: 100 });
  let release!: () => void, waiting: ReturnType<typeof request> | undefined;
  fixture.control.waitForStart = new Promise<void>(resolve => { release = resolve; });
  try {
    const { Id: id } = JSON.parse((await call(scope.socketPath, 'POST', '/containers/create', {})).text) as { Id: string };
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      waiting = request({ socketPath: scope.socketPath, path: `/containers/${id}/wait`, method: 'POST', agent: false }, resolve);
      waiting.once('error', reject); waiting.end();
    });
    const ended = new Promise(resolve => { response.resume(); response.once('end', resolve); response.once('error', resolve); });
    await scope.close(); await ended;
    assert.equal(fixture.resources.containers.size, 0);
    await assert.rejects(stat(scope.directory), { code: 'ENOENT' });
  } finally { release(); waiting?.destroy(); await scope.close(); await fixture.close(); }
});
