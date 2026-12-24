import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noopLogger } from '@nerax-ai/logger';
import { createKubernetesExtensions } from './extensions/kubernetes';
import { connectedDefinition, type ConnectedToolContext } from './connected-tools';
import { createPlatform } from './platform';
import { validateTool } from './extensions/kubernetes-contracts';
import { writeKubernetes } from './extensions/kubernetes-write';

const scale = { resource: 'deployments', namespace: 'default', name: 'api', resourceVersion: '41', replicas: 2 };

test('restart preserves existing template metadata; stale objects never reach PATCH', async () => {
  const calls: { method: string; body?: unknown }[] = [];
  for (const metadata of [undefined, {}, { annotations: { existing: 'keep' }, labels: { app: 'api' } }]) {
    calls.length = 0;
    await writeKubernetes('k8s_restart', scale, () => '/namespaces/default', async (_path, method = 'GET', body) => {
      calls.push({ method, body }); return { metadata: { resourceVersion: '41' }, spec: { template: { metadata } } };
    });
    assert.deepEqual(calls.map(call => call.method), ['GET', 'PATCH']);
    const patch = calls[1]!.body as { op: string; path: string; value: unknown }[];
    assert.deepEqual(patch[0], { op: 'test', path: '/metadata/resourceVersion', value: '41' });
    assert.equal(patch.length, 2);
    assert.equal(patch[1]!.path, metadata && 'annotations' in metadata ? '/spec/template/metadata/annotations/kubectl.kubernetes.io~1restartedAt'
      : metadata ? '/spec/template/metadata/annotations' : '/spec/template/metadata');
    assert.equal(patch[1]!.op, 'add');
  }
  for (const tool of ['k8s_restart', 'k8s_set_image'] as const) {
    calls.length = 0;
    await assert.rejects(writeKubernetes(tool, scale, () => '/namespaces/default', async (_path, method = 'GET') => {
      calls.push({ method }); return { metadata: { resourceVersion: '42' } };
    }), { code: 'kubernetes_conflict' });
    assert.deepEqual(calls.map(call => call.method), ['GET']);
  }
});

test('K8s catalog separates read/write/destructive tools and keeps input previews complete', () => {
  const definitions = createKubernetesExtensions().map(plugin => connectedDefinition(plugin)!);
  assert.equal(definitions.length, 14);
  for (const name of ['k8s_resources', 'k8s_logs', 'k8s_metrics', 'k8s_version', 'k8s_events', 'k8s_rollout_status', 'k8s_pod_health'])
    assert.equal(definitions.find(tool => tool.name === name)?.sideEffects, 'read', name);
  for (const name of ['k8s_scale', 'k8s_restart', 'k8s_set_image', 'k8s_pause', 'k8s_suspend_cronjob', 'k8s_cordon'])
    assert.equal(definitions.find(tool => tool.name === name)?.sideEffects, 'write', name);
  assert.equal(definitions.find(tool => tool.name === 'k8s_delete_pod')?.sideEffects, 'destructive');
  const maximumImage = { resource: 'statefulsets', namespace: 'a'.repeat(63), name: 'a'.repeat(63), resourceVersion: '9'.repeat(64), container: 'a'.repeat(63), image: 'a'.repeat(256) };
  validateTool('k8s_set_image', maximumImage); assert.ok(JSON.stringify(maximumImage).length <= 760);
});

test('K8s fixed operations enforce write opt-in, namespaces, node opt-in and object preconditions without retries', async t => {
  const calls: { path: string; method: string; body: unknown }[] = [];
  let conflict = false;
  const server = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    calls.push({ path: req.url!, method: req.method!, body: raw ? JSON.parse(raw) : null });
    res.writeHead(conflict ? 409 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ metadata: { name: 'api', resourceVersion: '41', uid: 'pod-uid' }, spec: { containers: [{ name: 'app', image: 'old:v1' }], template: { metadata: {}, spec: { containers: [{ name: 'app', image: 'old:v1' }] } } }, status: { phase: 'Running' } }));
  })().catch(error => res.destroy(error)); }).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const origin = `http://127.0.0.1:${address.port}`;
  const tools = createKubernetesExtensions({ allowedPrivateOrigins: [origin] }).map(plugin => connectedDefinition(plugin)!);
  const ctx = { sessionId: 'test', toolCallId: 'test', workingDirectory: '/tmp', logger: noopLogger };
  const bound: ConnectedToolContext = { origin, configuration: { namespaces: 'default', access: 'read-write', allowNodes: 'true' }, secrets: { token: 'synthetic-cluster-token' }, environment: {} };
  const invoke = (name: string, input: object, binding = bound) => tools.find(tool => tool.name === name)!.execute(input as Record<string, unknown>, ctx, binding);
  const readOnlyBindings: ConnectedToolContext[] = [{ ...bound, configuration: { namespaces: 'default' } }, { ...bound, configuration: { namespaces: 'default', access: 'read-only' } }];
  for (const binding of readOnlyBindings)
    await assert.rejects(invoke('k8s_scale', scale, binding));
  for (const input of [{ ...scale, namespace: 'kube-system' }, { ...scale, method: 'DELETE' }, { ...scale, name: '../secrets' }, { ...scale, replicas: 10001 }, { ...scale, resource: 'secrets' }, { ...scale, resourceVersion: undefined }])
    await assert.rejects(invoke('k8s_scale', input));
  await assert.rejects(invoke('k8s_cordon', { name: 'node-one', resourceVersion: '41', unschedulable: true }, { ...bound, configuration: { namespaces: 'default', access: 'read-write' } }));
  assert.equal(calls.length, 0);
  for (const [name, input, path] of [
    ['k8s_events', { namespace: 'default', name: 'api' }, '/api/v1/namespaces/default/events?limit=25&fieldSelector=involvedObject.name%3Dapi'],
    ['k8s_rollout_status', { resource: 'deployments', namespace: 'default', name: 'api' }, '/apis/apps/v1/namespaces/default/deployments/api'],
    ['k8s_pod_health', { namespace: 'default', name: 'api' }, '/api/v1/namespaces/default/pods/api'],
  ] as const) {
    const result = await invoke(name, input);
    assert.equal(result.success, true); assert.equal(calls.at(-1)!.path, path); assert.equal(calls.at(-1)!.method, 'GET');
    await assert.rejects(invoke(name, { ...input, namespace: 'kube-system' }));
  }
  const cases: [string, object, string, string][] = [
    ['k8s_scale', scale, '/apis/apps/v1/namespaces/default/deployments/api/scale', 'PATCH'],
    ['k8s_restart', { resource: 'deployments', namespace: 'default', name: 'api', resourceVersion: '41' }, '/apis/apps/v1/namespaces/default/deployments/api', 'PATCH'],
    ['k8s_set_image', { resource: 'deployments', namespace: 'default', name: 'api', resourceVersion: '41', container: 'app', image: 'registry.example/app:v2' }, '/apis/apps/v1/namespaces/default/deployments/api', 'PATCH'],
    ['k8s_pause', { namespace: 'default', name: 'api', resourceVersion: '41', paused: false }, '/apis/apps/v1/namespaces/default/deployments/api', 'PATCH'],
    ['k8s_suspend_cronjob', { namespace: 'default', name: 'api', resourceVersion: '41', suspend: true }, '/apis/batch/v1/namespaces/default/cronjobs/api', 'PATCH'],
    ['k8s_cordon', { name: 'node-one', resourceVersion: '41', unschedulable: false }, '/api/v1/nodes/node-one', 'PATCH'],
    ['k8s_delete_pod', { namespace: 'default', name: 'api', resourceVersion: '41', uid: 'pod-uid' }, '/api/v1/namespaces/default/pods/api', 'DELETE'],
  ];
  for (const [name, input, path, method] of cases) {
    await invoke(name, input);
    const last = calls.at(-1)!; assert.equal(last.path, path); assert.equal(last.method, method);
    if (method === 'PATCH') assert.deepEqual((last.body as unknown[])[0], { op: 'test', path: '/metadata/resourceVersion', value: '41' });
    else assert.deepEqual((last.body as { preconditions: unknown }).preconditions, { uid: 'pod-uid', resourceVersion: '41' });
  }
  const count = calls.length;
  await assert.rejects(invoke('k8s_set_image', { resource: 'deployments', namespace: 'default', name: 'api', resourceVersion: '41', container: 'missing', image: 'app:v2' }));
  assert.equal(calls.length, count + 1); assert.equal(calls.at(-1)!.method, 'GET');
  conflict = true;
  await assert.rejects(invoke('k8s_scale', scale));
  assert.equal(calls.length, count + 2, 'conflicts do not retry');
});

test('real Cortx gates each K8s write; deny, cancel, revocation and stale approvals produce no write', { timeout: 30000 }, async () => {
  let writes = 0;
  const exposed: string[][] = [];
  const server = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (!req.url!.startsWith('/v1/')) {
      if (req.method !== 'GET') writes++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ metadata: { resourceVersion: '41' }, spec: { replicas: 1 } })); return;
    }
    const body = JSON.parse(raw); exposed.push((body.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name));
    const finished = body.messages.some((message: { role: string }) => message.role === 'tool');
    const delegate = (body.tools ?? []).some((tool: { function: { name: string } }) => tool.function.name === 'agent');
    const delta = finished ? { content: 'done' } : { tool_calls: [{ index: 0, id: 'scale-call', type: 'function', function: delegate
      ? { name: 'agent', arguments: JSON.stringify({ prompt: 'Scale the workload.', description: 'attempt write', run_in_background: false }) }
      : { name: 'k8s_scale', arguments: JSON.stringify(scale) } }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ id: 'fixture', model: 'fixture', choices: [{ delta: {}, finish_reason: finished ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
  })().catch(error => res.destroy(error)); }).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-k8s-write-'));
  const network = { allowedPrivateOrigins: [origin] }, extensions = createKubernetesExtensions(network);
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(2), network, workspaceRoot: root, extensions });
  try {
    const owner = await p.identity.createUser('writer', 'write-test-password');
    const other = await p.identity.createUser('other', 'other-test-password');
    const plugin = extensions.find(plugin => plugin.manifest.name === 'k8s_scale')!;
    const resource = await p.resources.create(owner.id, { name: 'scale', spec: { kind: 'extension', pluginId: plugin.manifest.id, version: plugin.manifest.version, contributions: [{ use: `${plugin.manifest.id}/k8s_scale` }] } });
    await p.resources.publish(owner.id, resource.id, 'private');
    const cluster = p.toolConnections.create(owner.id, { name: 'cluster', kind: 'kubernetes', origin, configuration: { namespaces: 'default', access: 'read-write' }, secrets: { token: 'synthetic-k8s-secret' } });
    const agent = p.agents.create(owner.id, { name: 'writer', description: '', definition: { instructions: 'Use scale.', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(owner.id, agent.id, 'private');
    const model = p.connections.create(owner.id, { name: 'model', protocol: 'openai-chat', model: 'fixture', baseURL: origin + '/v1', apiKey: 'synthetic-model-secret', capabilities: ['tools'] });
    const instance = p.instances.create(owner.id, { name: 'default', agentId: agent.id, connectionId: model.id, resourceBindings: { [resource.id]: cluster.id } });
    for (const action of ['yes', 'yes', 'no', 'cancel', 'deny', 'read-only', 'child-no', 'child-yes', 'revoke'] as const) {
      const before = writes;
      if (action === 'read-only') p.toolConnections.update(owner.id, cluster.id, { configuration: { namespaces: 'default' } });
      const child = action.startsWith('child-');
      if (child) p.toolConnections.update(owner.id, cluster.id, { configuration: { namespaces: 'default', access: 'read-write' } });
      let instanceId = instance.id;
      if (child) {
        const childAgent = p.agents.create(owner.id, { name: action, description: '', definition: { ...agent.definition, subAgents: { maxCalls: 1, maxConcurrent: 1 } } });
        p.agents.publish(owner.id, childAgent.id, 'private');
        instanceId = p.instances.create(owner.id, { name: 'default', agentId: childAgent.id, connectionId: model.id, resourceBindings: { [resource.id]: cluster.id } }).id;
      }
      const run = p.runs.create(owner.id, { instanceId, input: 'scale', approvalMode: action === 'deny' ? 'deny' : 'interactive', timeoutMs: 8000 });
      assert.equal(run.toolDescriptors?.length, 1);
      assert.equal(run.toolDescriptors[0]!.name, 'k8s_scale');
      assert.equal(run.toolDescriptors[0]!.version, '0.3.0');
      assert.equal(run.toolDescriptors[0]!.presentation?.title, 'Scale workload replicas');
      assert.ok(!JSON.stringify(run.toolDescriptors).includes('synthetic-'));
      if (action !== 'deny') {
        let pending;
        for (let i = 0; i < 300; i++) { pending = p.runs.get(owner.id, run.id).interaction; if (pending) break; await delay(10); }
        assert.equal(pending?.kind, 'approval', JSON.stringify(p.runs.events(owner.id, run.id))); assert.equal(writes, before);
        assert.equal(pending.context?.toolName, 'k8s_scale', 'delegation cannot approve a child tool implicitly');
        assert.deepEqual(JSON.parse(pending.context!.inputPreview!), scale, 'complete final parameters, not a truncated preview');
        await assert.rejects(p.runs.answerInteraction(other.id, run.id, { requestId: pending.requestId, response: 'yes' }));
        if (action === 'cancel') await p.runs.cancel(owner.id, run.id);
        else if (action === 'revoke') p.toolConnections.update(owner.id, cluster.id, { enabled: false });
        else await p.runs.answerInteraction(owner.id, run.id, { requestId: pending.requestId, response: action === 'read-only' || action === 'child-yes' ? 'yes' : action === 'child-no' ? 'no' : action });
        await assert.rejects(p.runs.answerInteraction(owner.id, run.id, { requestId: pending.requestId, response: 'yes' }));
      }
      const done = await p.runs.wait(owner.id, run.id, 8000);
      assert.notEqual(done.error?.code, 'timeout', 'the test must reach an actual approval outcome, not rely on a deadline');
      assert.equal(writes, before + (action === 'yes' || action === 'child-yes' ? 1 : 0), action);
      assert.ok(!JSON.stringify(p.runs.events(owner.id, run.id)).includes('synthetic-k8s-secret'));
    }
    assert.ok(exposed.length); for (const names of exposed) assert.ok(names.every(name => name === 'k8s_scale' || name === 'agent'), 'only the selected tool and explicitly allowed delegation enter the model');
  } finally { await p.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
});
