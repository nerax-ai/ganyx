import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlatform } from './platform';

const frame = (res: ServerResponse, value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);

for (const kind of ['http', 'openapi'] as const) test(`real Cortx loop calls selected ${kind} tools through native contributions, uses each caller key, and does not expose keys to the model`, async () => {
  const models: Record<string, unknown>[] = [], toolKeys: string[] = [];
  const server = createServer((req, res) => { void (async () => {
    if (req.url?.startsWith('/api/status')) {
      toolKeys.push(req.headers.authorization!);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'healthy', key: 'todo-id', sample: 'filter?key=todo', authorization: 'Bearer temporary-grant', echo: req.headers.authorization!.slice('Bearer '.length) }));
      return;
    }
    assert.equal(req.url, '/v1/chat/completions');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    models.push(body);
    const messages = body.messages as { role: string; content: unknown }[];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (messages.some(message => message.role === 'tool')) {
      assert.ok(!JSON.stringify(body).includes('alpha-tool-secret'));
      assert.ok(!JSON.stringify(body).includes('beta-tool-secret'));
      frame(res, { id: 'reply', model: 'fixture', choices: [{ delta: { content: 'healthy' }, finish_reason: null }] });
      frame(res, { id: 'reply', model: 'fixture', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } });
    } else {
      assert.deepEqual((body.tools as { function: { name: string } }[]).map(tool => tool.function.name), ['service_status']);
      frame(res, { id: 'reply', model: 'fixture', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_status', type: 'function', function: { name: 'service_status', arguments: kind === 'http' ? '{"namespace":"dev"}' : '{"query":{"namespace":"dev"}}' } }] }, finish_reason: null }] });
      frame(res, { id: 'reply', model: 'fixture', choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    }
    res.end('data: [DONE]\n\n');
  })().catch(error => res.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-resource-runtime-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5), workspaceRoot: root,
    network: { allowedPrivateOrigins: [origin] } });
  try {
    const alice = await p.identity.createUser('alice', 'resource-test-password'), bob = await p.identity.createUser('bob', 'resource-test-password');
    const toolSpec = (method: 'GET' | 'POST' = 'GET') => kind === 'http' ? { kind: 'http', name: 'service_status', description: 'Read service status', baseURL: origin + '/api', path: 'status', method,
      credentialRequired: true, sideEffects: method === 'GET' ? 'read' : 'write', inputSchema: { type: 'object', properties: { namespace: { type: 'string' } }, required: ['namespace'], additionalProperties: false } } :
      { kind: 'openapi', name: 'service', baseURL: origin + '/api', credentialRequired: true, operations: [{ operationId: 'status', name: 'service_status' }],
        document: { openapi: '3.1.0', paths: { '/status': { [method.toLowerCase()]: { operationId: 'status', parameters: [{ in: 'query', name: 'namespace', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Status', content: { 'application/json': { schema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] } } } } } } } } } };
    const resource = await p.resources.create(alice.id, { name: 'status', spec: toolSpec() });
    await p.resources.publish(alice.id, resource.id, 'public');
    const agent = p.agents.create(alice.id, { name: 'status', description: '', definition: { instructions: 'Use service_status and answer.', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(alice.id, agent.id, 'public');
    const runs = [];
    for (const [user, secret] of [[alice, 'alpha-tool-secret'], [bob, 'beta-tool-secret']] as const) {
      const model = p.connections.create(user.id, { name: 'model', model: 'fixture', protocol: 'openai-chat', baseURL: origin + '/v1', apiKey: 'synthetic-model-secret', capabilities: ['tools'] });
      const tool = p.toolConnections.create(user.id, { name: 'tool', origin, headers: { authorization: `Bearer ${secret}` } });
      const instance = p.instances.create(user.id, { agentId: agent.id, name: 'default', connectionId: model.id, resourceBindings: { [resource.id]: tool.id } });
      const run = p.runs.create(user.id, { instanceId: instance.id, input: 'check status' });
      runs.push({ owner: user.id, run });
    }
    for (const { owner, run } of runs) {
      const done = await p.runs.wait(owner, run.id, 5000);
      assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
      assert.equal(done.text, 'healthy');
      assert.equal(done.usage?.inputTokens, 30);
      const events = p.runs.events(owner, run.id);
      assert.ok(events.some(event => event.type === 'tool_use'));
      assert.doesNotMatch(JSON.stringify(events), /tool-secret|temporary-grant/);
    }
    assert.deepEqual(toolKeys.sort(), ['Bearer alpha-tool-secret', 'Bearer beta-tool-secret']);
    assert.equal(models.length, 4);
    for (const model of models) {
      const tool = (model.messages as { role: string; content: string }[]).find(message => message.role === 'tool');
      if (!tool) continue;
      assert.match(tool.content, /todo-id/);
      assert.match(tool.content, /filter[?]key=todo/);
      assert.ok(!JSON.stringify(model).includes('temporary-grant'));
    }
    await p.resources.update(alice.id, resource.id, { spec: toolSpec('POST') });
    await p.resources.publish(alice.id, resource.id, 'public');
    p.agents.update(alice.id, agent.id, { definition: { ...agent.definition, resources: [{ id: resource.id, revision: 2 }] } });
    p.agents.publish(alice.id, agent.id, 'public');
    p.instances.update(alice.id, runs[0]!.run.instanceId, { revision: 2 });
    const write = p.runs.create(alice.id, { instanceId: runs[0]!.run.instanceId, input: 'attempt write' });
    assert.equal((await p.runs.wait(alice.id, write.id, 5000)).status, 'succeeded');
    assert.equal(toolKeys.length, 2, 'native approval deny must prevent external write despite the model attempting the call');
    assert.ok(p.runs.events(alice.id, write.id).some(event => event.type === 'tool_result' && (event.data as { isError?: boolean }).isError));
  } finally {
    await p.close(); server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
