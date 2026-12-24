import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createActionsHandler } from './worker-actions';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { createPlatform } from './platform';
import { createApp } from './app';
import { runWorker } from './worker-client';
import { defineExtensionResource } from './resource-authoring';

async function prepareBundle(root: string) {
    const bundle = join(root, 'bundle'), cache = join(root, 'cache');
    await mkdir(bundle); await mkdir(cache, { mode: 0o700 });
    await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ steps: [{ id: 'proof', run: 'node probe.cjs' }] }));
    await writeFile(join(bundle, 'probe.cjs'), `const {readFileSync,appendFileSync}=require('node:fs');
const {input,scope}=JSON.parse(readFileSync(process.env.GANYX_INPUT_FILE,'utf8'));
const token=process.env.ACTIONS_RUNTIME_TOKEN, base=process.env.ACTIONS_RUNTIME_URL;
async function request(path,method='GET',body){const response=await fetch(new URL(path,base),{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});if(!response.ok)throw new Error('protocol_'+response.status);return response.status===204?undefined:response.json()}
async function main(){
  const found=await request('_apis/artifactcache/cache?keys=deps&version=v1');
  let restored='';
  if(found){const response=await fetch(found.archiveLocation,{headers:{authorization:'Bearer '+token}});if(!response.ok)throw new Error('cache');restored=await response.text()}
  else if(input.value){const value=input.value;const {cacheId}=await request('_apis/artifactcache/caches','POST',{key:'deps',version:'v1',cacheSize:Buffer.byteLength(value)});const response=await fetch(new URL('_apis/artifactcache/caches/'+cacheId,base),{method:'PATCH',headers:{authorization:'Bearer '+token,'content-range':'bytes 0-'+(Buffer.byteLength(value)-1)+'/*'},body:value});if(response.status!==204)throw new Error('upload');await request('_apis/artifactcache/caches/'+cacheId,'POST',{size:Buffer.byteLength(value)})}
  const scp=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString()).scp.split(':');
  const identity={workflow_run_backend_id:scp[1],workflow_job_run_backend_id:scp[2],name:'report'};
  if(identity.workflow_run_backend_id!==scope.runId)throw new Error('scope');
  const created=await request('twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact','POST',identity);
  const value='report-'+scope.ownerId;
  const upload=await fetch(created.signed_upload_url,{method:'PUT',body:value});if(!upload.ok)throw new Error('artifact_upload');
  await request('twirp/github.actions.results.api.v1.ArtifactService/FinalizeArtifact','POST',{...identity,size:String(Buffer.byteLength(value))});
  appendFileSync(process.env.GITHUB_OUTPUT,'restored='+restored+'\\ncredential='+token+'\\n');
}
main().catch(()=>process.exit(2));
`);
    return { bundle, cache };
}

test('real legacy workflows use persistent owner-scoped cache and finalize artifacts through the existing Worker callback',
  { skip: !process.env.GANYX_LEGACY_ACTIONS_MODULE, timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'ganyx-actions-services-real-')), { bundle, cache } = await prepareBundle(root);
    const saved: { owner: string; value: unknown }[] = [];
    const handler = createActionsHandler({ runtimeFile: resolve(process.env.GANYX_ACTIONS_RUNTIME!), engineFile: resolve(process.env.GANYX_LEGACY_ACTIONS_MODULE!),
      bundleRoot: bundle, workflowFile: 'workflow.json', cacheDirectory: cache, namespace: 'fixture-v1', env: { PATH: process.env.PATH! }, timeoutMs: 10_000 });
    const invoke = async (owner: string, value?: string) => {
      const result = await handler({ value }, { scope: { ownerId: owner, sessionId: `session-${owner}`, runId: `run-${owner}` }, signal: new AbortController().signal,
        async saveArtifact(value) { saved.push({ owner, value }); return { artifactId: `native-${saved.length}` } as import('@ganyx/contracts').RunArtifact; } }) as { steps: { outputs: Record<string, string> }[] };
      assert.equal(result.steps[0]!.outputs.credential, '[REDACTED]');
      return result.steps[0]!.outputs.restored;
    };
    try {
      assert.deepEqual(await Promise.all([invoke('alice', 'alice-cache'), invoke('bob', 'bob-cache')]), ['', '']);
      assert.deepEqual(await Promise.all([invoke('alice'), invoke('bob')]), ['alice-cache', 'bob-cache']);
      assert.equal(saved.length, 4);
      assert.ok(saved.every(item => (item.value as { contentBase64: string }).contentBase64 === Buffer.from(`report-${item.owner}`).toString('base64')));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

test('native Cortx Runs use Actions via real Worker HTTP and persist private archives in the platform artifact service',
  { skip: !process.env.GANYX_LEGACY_ACTIONS_MODULE, timeout: 30_000 }, async () => {
    const upstream = createServer((req, res) => { void (async () => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), tool = body.messages.find((message: { role: string }) => message.role === 'tool');
      const prompt = body.messages.find((message: { role: string }) => message.role === 'user').content;
      const delta = tool ? { content: tool.content } : { tool_calls: [{ index: 0, id: 'workflow-call', type: 'function',
        function: { name: 'approved_workflow', arguments: JSON.stringify({ value: prompt }) } }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'actions', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ id: 'actions', model: 'fixture', choices: [{ delta: {}, finish_reason: tool ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
    })().catch(error => res.destroy(error)); }).listen(0, '127.0.0.1');
    await once(upstream, 'listening'); const address = upstream.address(); assert.ok(address && typeof address !== 'string');
    const modelOrigin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-actions-platform-'));
    const { bundle, cache } = await prepareBundle(root), stop = new AbortController(), workerToken = 'synthetic-actions-worker-token-at-least-32-characters';
    const action = { id: 'approved_workflow', description: 'Execute the deployment-reviewed workflow', sideEffects: 'read' as const,
      inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }, outputSchema: { type: 'object' } };
    const p = createPlatform({ databasePath: join(root, 'platform.sqlite'), workspaceRoot: join(root, 'runs'), masterKey: new Uint8Array(32).fill(19), publicOrigin: 'http://localhost',
      network: { allowedPrivateOrigins: [modelOrigin] }, workers: { leaseTtlMs: 3000, actions: [action], workers: [{ id: 'actions', token: workerToken, capacity: 2, actions: [action.id] }] } });
    const server = serve({ hostname: '127.0.0.1', port: 0, fetch: createApp(p).fetch }); await once(server, 'listening');
    const port = server.address(); assert.ok(port && typeof port !== 'string'); const origin = `http://127.0.0.1:${port.port}`;
    const worker = runWorker({ url: origin, token: workerToken, signal: stop.signal, concurrency: 2, pollMs: 25,
      handlers: { approved_workflow: createActionsHandler({ runtimeFile: resolve(process.env.GANYX_ACTIONS_RUNTIME!), engineFile: resolve(process.env.GANYX_LEGACY_ACTIONS_MODULE!),
        bundleRoot: bundle, workflowFile: 'workflow.json', cacheDirectory: cache, namespace: 'platform-workflow', env: { PATH: process.env.PATH! } }) } });
    try {
      const alice = await p.identity.createUser('alice', 'actions-native-test-password'), bob = await p.identity.createUser('bob', 'actions-native-test-password');
      const native = p.extensions.list().find(item => item.pluginId === '@ganyx-worker/actions'); assert.ok(native);
      const resource = await p.resources.create(alice.id, { name: 'workflow', spec: defineExtensionResource({ pluginId: native.pluginId, version: native.version, contributions: [{ use: `${native.pluginId}/${action.id}` }] }) });
      await p.resources.publish(alice.id, resource.id, 'public');
      const agent = p.agents.create(alice.id, { name: 'workflow', description: '', definition: { instructions: 'Use approved_workflow.', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [{ id: resource.id, revision: 1 }] } });
      p.agents.publish(alice.id, agent.id, 'public');
      const work = [alice, bob].map(user => {
        const connection = p.connections.create(user.id, { name: 'model', protocol: 'openai-chat', baseURL: modelOrigin + '/v1', model: 'fixture', apiKey: `synthetic-actions-model-${user.username}`, capabilities: ['tools'] });
        const instance = p.instances.create(user.id, { name: 'workflow', agentId: agent.id, connectionId: connection.id });
        return { user, instance, run: p.runs.create(user.id, { instanceId: instance.id, input: `${user.username}-private-cache` }) };
      });
      await Promise.all(work.map(async ({ user, run }) => {
        const done = await p.runs.wait(user.id, run.id, 10_000); assert.equal(done.status, 'succeeded', JSON.stringify(done));
        assert.ok(!JSON.stringify(p.runs.events(user.id, run.id)).includes('Actions.Results:'), 'temporary service credential must not enter the persisted event stream');
        const [artifact] = await p.artifacts.list(user.id, run.id); assert.ok(artifact); assert.equal(artifact.name, 'report.zip');
        assert.equal(Buffer.from((await p.artifacts.get(user.id, run.id, artifact.artifactId)).contentBase64, 'base64').toString(), `report-${user.id}`);
        const token = p.identity.createSession(user.id).token, other = p.identity.createSession(user.id === alice.id ? bob.id : alice.id).token;
        const path = `${origin}/v1/runs/${run.id}/artifacts/${artifact.artifactId}/content`;
        assert.equal(await (await fetch(path, { headers: { authorization: `Bearer ${token}` } })).text(), `report-${user.id}`);
        assert.equal((await fetch(path, { headers: { authorization: `Bearer ${other}` } })).status, 404);
      }));
      for (const { user, instance } of work) {
        const second = p.runs.create(user.id, { instanceId: instance.id, input: 'ignore-new-value' });
        const done = await p.runs.wait(user.id, second.id, 10_000); assert.equal(done.status, 'succeeded', JSON.stringify(done));
        assert.match(done.text!, new RegExp(`${user.username}-private-cache`));
        assert.ok(!done.text!.includes(user.id === alice.id ? 'bob-private-cache' : 'alice-private-cache'));
      }
    } finally {
      stop.abort(); await worker; await p.close();
      if ('closeAllConnections' in server) server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
