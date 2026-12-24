import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startActionDockerScope } from '../apps/server/src/action-docker';
import { createActionsHandler } from '../apps/server/src/worker-actions';
import type { RunArtifact } from '../packages/contracts/src/index';

// Explicit opt-in only: this suite creates real resources on the selected local daemon.
const image = process.env.GANYX_DOCKER_TEST_IMAGE ?? '', serviceImage = process.env.GANYX_DOCKER_SERVICE_IMAGE ?? '';
const socketPath = process.env.GANYX_DOCKER_TEST_SOCKET ?? '', executable = process.env.GANYX_DOCKER_TEST_CLI ?? '';
const runtimeFile = process.env.GANYX_ACTIONS_RUNTIME ?? '', engineFile = process.env.GANYX_LEGACY_ACTIONS_MODULE ?? '';
const runtimeServiceHost = process.env.GANYX_DOCKER_SERVICE_HOST ?? '';
assert.equal(process.env.GANYX_DOCKER_TEST_AUTHORIZED, '1', 'explicit authorization for an isolated Docker daemon is required');
assert.equal(process.platform, 'linux');
for (const value of [image, serviceImage]) assert.match(value, /^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/);
for (const value of [socketPath, executable, runtimeFile, engineFile]) assert.ok(isAbsolute(value), 'operator paths must be absolute');
assert.ok(Object.values(networkInterfaces()).flat().some(value => value?.family === 'IPv4' && value.address === runtimeServiceHost), 'runtime service host must be a local IPv4 reachable by sibling containers');
const exec = promisify(execFile), label = 'io.ganyx.actions.scope';
const daemonEnv = { PATH: process.env.PATH!, DOCKER_HOST: `unix://${socketPath}` };
const docker = async (args: string[], env = daemonEnv) => (await exec(executable, args, { env, timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 1_000_000 })).stdout.trim();
const inventory = async () => Object.fromEntries(await Promise.all([
  ['container', ['ps', '-aq']], ['network', ['network', 'ls', '-q']], ['volume', ['volume', 'ls', '-q']], ['image', ['image', 'ls', '-aq']],
].map(async ([kind, args]) => [kind, (await docker([...(args as string[]), '--filter', `label=${label}`])).split('\n').filter(Boolean).sort()])));
async function removeTestDirectory(root: string, baseline: Awaited<ReturnType<typeof inventory>>) {
  assert.deepEqual(await inventory(), baseline, `Docker cleanup is unconfirmed; retain diagnostics and mounted files at ${root}`);
  await rm(root, { recursive: true, force: true });
}

test('real Linux Docker scopes isolate identical names, binds and volumes without touching a concurrent scope', { timeout: 150_000 }, async () => {
  const baseline = await inventory(), root = await mkdtemp(join(tmpdir(), 'ganyx-docker-mount-'));
  const scopes = await Promise.all([0, 1].map(() => startActionDockerScope({ socketPath, executable, toolPath: process.env.PATH! })));
  const anonymous: string[] = [];
  try {
    await writeFile(join(root, 'proof'), 'fixed-bind-proof');
    for (const scope of scopes) {
      const env = { ...daemonEnv, ...scope.environment };
      await docker(['network', 'create', 'same-network'], env);
      const id = await docker(['run', '-d', '--name', 'same-container', '--network', 'same-network',
        '--mount', `type=bind,src=${root},dst=/proof,readonly`, '-v', 'same-volume:/named', '-v', '/anonymous', image,
        '/bin/sh', '-c', 'test "$(cat /proof/proof)" = fixed-bind-proof && sleep 120'], env);
      const [container] = JSON.parse(await docker(['inspect', id]));
      assert.equal(container.Config.Labels[label], scope.id);
      assert.ok(container.Name.includes(scope.id));
      const mount = container.Mounts.find((value: { Destination: string }) => value.Destination === '/anonymous');
      anonymous.push(mount.Name);
      assert.ok(container.Mounts.find((value: { Destination: string; Name: string }) => value.Destination === '/named').Name.includes(scope.id));
      // The proxy forces v=1 even when the old engine explicitly asks not to remove volumes.
      if (scope === scopes[0]) await docker(['rm', '-f', id], env);
    }
    await scopes[0]!.close();
    const other = await docker(['ps', '-aq', '--filter', `label=${label}=${scopes[1]!.id}`]);
    assert.ok(other, 'closing one invocation must preserve the concurrent invocation');
    await scopes[1]!.close();
    for (const name of anonymous) await assert.rejects(docker(['volume', 'inspect', name]));
    assert.deepEqual(await inventory(), baseline);
  } finally {
    await Promise.allSettled(scopes.map(scope => scope.close()));
    await removeTestDirectory(root, baseline);
  }
});

test('real Docker wait outlives the ordinary request deadline and returns the container result', { timeout: 20_000 }, async () => {
  const baseline = await inventory(), scope = await startActionDockerScope({ socketPath, executable, toolPath: process.env.PATH!, requestTimeoutMs: 2000 });
  try {
    const output = await docker(['run', '--rm', image, '/bin/sh', '-c', 'sleep 3; echo long-wait-proof'], { ...daemonEnv, ...scope.environment });
    assert.equal(output, 'long-wait-proof');
  } finally { await scope.close(); assert.deepEqual(await inventory(), baseline); }
});

test('actual legacy Actions use real Dockerfile actions, job/service networking and container-reachable private cache/artifacts', { timeout: 180_000 }, async () => {
  const baseline = await inventory(), root = await mkdtemp(join(tmpdir(), 'ganyx-docker-actions-'));
  const bundle = join(root, 'bundle'), cache = join(root, 'cache'), workspaces = join(root, 'workspaces');
  await mkdir(join(bundle, 'actions/probe'), { recursive: true }); await mkdir(cache, { mode: 0o700 }); await mkdir(workspaces);
  const marker = randomUUID(), saved: { owner: string; bytes: string }[] = [];
  // Both runs intentionally build the same local action and use the same job/service names.
  await writeFile(join(bundle, 'actions/probe/Dockerfile'), `FROM ${image}\nLABEL io.ganyx.test.marker="${marker}"\nVOLUME /anonymous\nENTRYPOINT ["node", "/github/workspace/probe.cjs"]\n`);
  await writeFile(join(bundle, 'actions/probe/action.yml'), 'name: real-probe\nruns:\n  using: docker\n  image: Dockerfile\n');
  await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ jobs: { proof: {
    container: image, services: { cache: { image: serviceImage, volumes: ['/anonymous'] } },
    steps: [{ uses: './actions/probe', env: { PROBE_STEP: 'action' } }, { run: 'node probe.cjs', env: { PROBE_STEP: 'run' } }],
  } } }));
  await writeFile(join(bundle, 'probe.cjs'), `const fs=require('node:fs');
async function main(){
 const {input,scope}=JSON.parse(fs.readFileSync(process.env.GANYX_INPUT_FILE,'utf8'));
 const service=await fetch('http://cache',{signal:AbortSignal.timeout(10000)});if(!service.ok)throw Error('service_network');await service.body.cancel();
 const base=process.env.ACTIONS_RUNTIME_URL,token=process.env.ACTIONS_RUNTIME_TOKEN;
 async function call(path,method='GET',body){const r=await fetch(new URL(path,base),{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});if(!r.ok)throw Error('runtime_'+r.status);return r.status===204?null:r.json();}
 const hit=await call('_apis/artifactcache/cache?keys=deps&version=v1');let restored='';
 if(hit){const r=await fetch(hit.archiveLocation,{headers:{authorization:'Bearer '+token}});if(!r.ok)throw Error('restore');restored=await r.text();}
 else{const value=input.value;const {cacheId}=await call('_apis/artifactcache/caches','POST',{key:'deps',version:'v1',cacheSize:Buffer.byteLength(value)});const r=await fetch(new URL('_apis/artifactcache/caches/'+cacheId,base),{method:'PATCH',headers:{authorization:'Bearer '+token,'content-range':'bytes 0-'+(Buffer.byteLength(value)-1)+'/*'},body:value});if(r.status!==204)throw Error('upload');await call('_apis/artifactcache/caches/'+cacheId,'POST',{size:Buffer.byteLength(value)});}
 const scp=JSON.parse(Buffer.from(token.split('.')[1],'base64url')).scp.split(':');
 const identity={workflow_run_backend_id:scp[1],workflow_job_run_backend_id:scp[2],name:'report-'+process.env.PROBE_STEP};
 const created=await call('twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact','POST',identity);
 const value='${marker}-'+scope.ownerId;const upload=await fetch(created.signed_upload_url,{method:'PUT',body:value});if(!upload.ok)throw Error('artifact_upload');
 await call('twirp/github.actions.results.api.v1.ArtifactService/FinalizeArtifact','POST',{...identity,size:String(Buffer.byteLength(value))});
 fs.appendFileSync(process.env.GITHUB_OUTPUT,'proof=${marker}\\nrestored='+restored+'\\n');
}
main().catch(error=>{console.error(error.message);process.exitCode=2;});
`);
  const handler = createActionsHandler({ runtimeFile, engineFile, bundleRoot: bundle, workflowFile: 'workflow.json', cacheDirectory: cache,
    namespace: marker, workspaceRoot: workspaces, env: { PATH: process.env.PATH! }, timeoutMs: 60_000,
    docker: { socketPath, executable, runtimeServiceHost } });
  const invoke = async (owner: string, second = false) => handler({ value: `${owner}-private`, second }, {
    scope: { ownerId: owner, sessionId: `session-${owner}`, runId: `run-${owner}-${second}` }, signal: new AbortController().signal,
    async saveArtifact(value) { saved.push({ owner, bytes: Buffer.from(value.contentBase64, 'base64').toString() }); return { artifactId: randomUUID() } as RunArtifact; },
  }) as Promise<{ steps: { status: string; outputs: Record<string, string> }[] }>;
  try {
    const first = await Promise.allSettled(['alice', 'bob'].map(owner => invoke(owner)));
    for (const entry of first) {
      assert.equal(entry.status, 'fulfilled', entry.status === 'rejected' ? String(entry.reason) : undefined);
      const result = entry.value;
      assert.equal(result.steps.length, 2); assert.ok(result.steps.every(step => step.status === 'completed' && step.outputs.proof === marker));
      assert.equal(result.steps[0]!.outputs.restored, '');
    }
    for (const owner of ['alice', 'bob']) {
      const result = await invoke(owner, true);
      assert.ok(result.steps.every(step => step.outputs.restored === `${owner}-private`));
    }
    assert.equal(saved.length, 8); assert.ok(saved.every(value => value.bytes === `${marker}-${value.owner}`));
    assert.deepEqual(await readdir(workspaces), []);
    assert.deepEqual(await inventory(), baseline);
  } finally { await removeTestDirectory(root, baseline); }
});

for (const mode of ['failure', 'cancel', 'timeout'] as const) test(`real Actions ${mode} removes containers, service networks and anonymous volumes before acknowledging`, { timeout: 60_000 }, async () => {
  const baseline = await inventory(), root = await mkdtemp(join(tmpdir(), 'ganyx-docker-stop-'));
  const bundle = join(root, 'bundle'), cache = join(root, 'cache'), workspaces = join(root, 'workspaces');
  await mkdir(bundle); await mkdir(cache, { mode: 0o700 }); await mkdir(workspaces);
  await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ jobs: { test: {
    container: image, services: { cache: { image: serviceImage, volumes: ['/anonymous'] } },
    steps: [{ run: mode === 'failure' ? 'exit 3' : 'sleep 120' }],
  } } }));
  const stop = new AbortController(), handler = createActionsHandler({ runtimeFile, engineFile, bundleRoot: bundle, workflowFile: 'workflow.json',
    cacheDirectory: cache, namespace: 'real-stop', workspaceRoot: workspaces, env: { PATH: process.env.PATH! }, timeoutMs: mode === 'timeout' ? 5000 : 30_000,
    docker: { socketPath, executable, runtimeServiceHost } });
  try {
    const result = assert.rejects(handler({}, { scope: { ownerId: 'owner', sessionId: 'session', runId: randomUUID() }, signal: stop.signal,
      async saveArtifact() { throw Error('unexpected_artifact'); } }), new RegExp(`worker_process_${mode === 'failure' ? 'failed' : mode === 'cancel' ? 'cancelled' : 'timeout'}`));
    if (mode === 'cancel') {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && (await inventory()).container.length <= baseline.container.length) await delay(50);
      assert.ok((await inventory()).container.length > baseline.container.length, 'cancel after real Docker resources exist');
      stop.abort();
    }
    await result;
    assert.deepEqual(await readdir(workspaces), []);
    assert.deepEqual(await inventory(), baseline);
  } finally { stop.abort(); await removeTestDirectory(root, baseline); }
});
