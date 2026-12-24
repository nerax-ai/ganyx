import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPlatform } from './platform';
import { createApp } from './app';
import { apiDocument } from '../api-document';
import { defineCodeTool } from './resource-authoring';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

test('authenticated resource APIs expose lifecycle and caller bindings but deny anonymous and application-token management', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(5), extensions: [
    defineCodeTool({ pluginId: '@example/status', version: '1.0.0', name: 'status', inputSchema: { type: 'object' }, sideEffects: 'read',
      async execute() { throw new Error('validation must never execute native tools'); } }),
  ] });
  const app = createApp(p);
  const document = await apiDocument(), schemaId = 'https://ganyx.example/resource-contract';
  const ajv = new Ajv2020({ strict: false }); addFormats(ajv, { mode: 'fast' }); ajv.addSchema({ ...document, $id: schemaId });
  const call = async (path: string, method = 'GET', body?: unknown, token?: string) => {
    const response = await app.request(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (response.status !== 204) {
      const pattern = Object.keys(document.paths!).find(candidate => new RegExp('^' + candidate.replace(/\{[^}]+\}/g, '[^/]+') + '$').test(path));
      assert.ok(pattern, `route must exist in generated OpenAPI: ${path}`);
      const pointer = ['paths', pattern, method.toLowerCase(), 'responses', String(response.status), 'content', 'application/json', 'schema']
        .map(item => item.replace(/~/g, '~0').replace(/\//g, '~1')).join('/');
      const validate = ajv.compile({ $ref: `${schemaId}#/${pointer}` });
      assert.ok(validate(await response.clone().json()), `${method} ${path}: ${ajv.errorsText(validate.errors)}`);
    }
    return response;
  };
  try {
    const user = await p.identity.createUser('owner', 'resource-test-password');
    const token = p.identity.createSession(user.id).token;
    assert.equal((await call('/v1/extensions')).status, 401);
    const native = await call('/v1/extensions', 'GET', undefined, token);
    assert.equal(native.status, 200);
    assert.deepEqual(await native.json(), { items: [{ pluginId: '@example/status', version: '1.0.0', name: 'status',
      contributions: [{ use: '@example/status/status', type: 'agent.tool', sideEffects: 'read', tool: { name: 'status', inputSchema: { type: 'object' }, sideEffects: 'read' } }] },
      { pluginId: '@ganyx-artifacts/storage', version: '0.1.0', name: 'Run artifacts', contributions: [
        { use: '@ganyx-artifacts/storage/save_artifact', type: 'agent.tool', description: 'Save a private text artifact for this Run' },
        { use: '@ganyx-artifacts/storage/save_project', type: 'agent.tool', description: 'Save a private multi-file project ZIP for this Run' },
      ] }] });
    const extensionResponse = await call('/v1/resources', 'POST', { name: 'native', spec: { kind: 'extension', pluginId: '@example/status', version: '1.0.0',
      contributions: [{ use: '@example/status/status' }] } }, token);
    assert.equal(extensionResponse.status, 201, await extensionResponse.clone().text());
    const extension = await extensionResponse.json() as { id: string };
    assert.deepEqual(await (await call(`/v1/resources/${extension.id}/validate`, 'POST', undefined, token)).json(), { valid: true, tools: [] });
    assert.equal((await call(`/v1/resources/${extension.id}/publish`, 'POST', { visibility: 'private' }, token)).status, 201);
    assert.equal((await call('/v1/resources')).status, 401);
    const response = await call('/v1/resources', 'POST', { name: 'status', spec: { kind: 'http', name: 'status', baseURL: 'https://service.example/v1', path: 'status', inputSchema: { type: 'object' } } }, token);
    assert.equal(response.status, 201, await response.clone().text());
    const resource = await response.json() as { id: string };
    assert.equal((await call('/v1/resources', 'GET', undefined, token)).status, 200);
    assert.equal((await call(`/v1/resources/${resource.id}`, 'GET', undefined, token)).status, 200);
    assert.equal((await call(`/v1/resources/${resource.id}/validate`, 'POST', undefined, token)).status, 200);
    assert.equal((await call(`/v1/resources/${resource.id}/publish`, 'POST', { visibility: 'private' }, token)).status, 201);
    assert.equal((await call(`/v1/resources/${resource.id}/revisions`, 'GET', undefined, token)).status, 200);
    assert.equal((await call(`/v1/resources/${resource.id}/revisions/1`, 'GET', undefined, token)).status, 200);
    const guest = await p.identity.createUser('guest', 'resource-test-password');
    assert.equal((await call(`/v1/resources/${resource.id}/grants`, 'PUT', { userId: guest.id, allowed: true }, token)).status, 204);
    assert.equal((await call(`/v1/resources/${resource.id}/grants`, 'GET', undefined, token)).status, 200);
    assert.equal((await call(`/v1/resources/${resource.id}/rollback`, 'POST', { revision: 1 }, token)).status, 201);
    assert.equal((await call(`/v1/resources/${resource.id}/revisions/1/revoke`, 'POST', undefined, token)).status, 200);
    assert.equal((await call(`/v1/resources/${resource.id}`, 'PATCH', { enabled: false }, token)).status, 200);
    const imported = await call('/v1/resources', 'POST', { name: 'openapi', spec: { kind: 'openapi', name: 'service', baseURL: 'https://service.example/v1',
      operations: [{ operationId: 'status' }], document: { openapi: '3.1.0', paths: { '/status': { get: { operationId: 'status',
        responses: { '200': { description: 'Status', content: { 'application/json': { schema: { type: 'object' } } } } } } } } } } }, token);
    assert.equal(imported.status, 201, await imported.clone().text());
    const openapi = await imported.json() as { id: string };
    const validation = await call(`/v1/resources/${openapi.id}/validate`, 'POST', undefined, token);
    assert.deepEqual(await validation.json(), { valid: true, tools: ['service_status'] });
    assert.equal((await call(`/v1/resources/${openapi.id}/publish`, 'POST', { visibility: 'private' }, token)).status, 201);
    const mcpResponse = await call('/v1/resources', 'POST', { name: 'mcp', spec: { kind: 'mcp', name: 'service',
      baseURL: 'https://service.example/mcp', tools: [{ wireName: 'status', name: 'mcp_status' }] } }, token);
    assert.equal(mcpResponse.status, 201, await mcpResponse.clone().text());
    const mcp = await mcpResponse.json() as { id: string };
    assert.deepEqual(await (await call(`/v1/resources/${mcp.id}/validate`, 'POST', undefined, token)).json(), { valid: true, tools: ['mcp_status'] });
    assert.equal((await call(`/v1/resources/${mcp.id}/publish`, 'POST', { visibility: 'private' }, token)).status, 201);
    const files = { '.codex-plugin/plugin.json': JSON.stringify({ name: 'demo', version: '1.0.0' }), 'skills/check/SKILL.md': '---\ndescription: Check status\n---\nCheck status safely.' };
    assert.equal((await call('/v1/plugins/inspect', 'POST', { files })).status, 401);
    const inspected = await call('/v1/plugins/inspect', 'POST', { files }, token);
    assert.equal(inspected.status, 200);
    const catalog = await inspected.json() as { format: string; resources: { id: string; path: string }[] };
    assert.equal(catalog.format, 'codex');
    assert.deepEqual(catalog.resources.map(item => item.path), ['skills/check/SKILL.md']);
    const pluginResponse = await call('/v1/resources', 'POST', { name: 'plugin', spec: { kind: 'plugin', name: 'demo', files, selection: catalog.resources.map(item => item.id) } }, token);
    assert.equal(pluginResponse.status, 201, await pluginResponse.clone().text());
    const plugin = await pluginResponse.json() as { id: string };
    assert.equal((await call(`/v1/resources/${plugin.id}/validate`, 'POST', undefined, token)).status, 200);
    assert.equal((await call(`/v1/resources/${plugin.id}/publish`, 'POST', { visibility: 'private' }, token)).status, 201);
    const connection = await call('/v1/tool-connections', 'POST', { name: 'service', origin: 'https://service.example', headers: { authorization: 'Bearer synthetic-private-key' } }, token);
    assert.equal(connection.status, 201);
    const bound = await connection.json() as { id: string };
    assert.equal((await call(`/v1/tool-connections/${bound.id}`, 'GET', undefined, token)).status, 200);
    assert.ok(!JSON.stringify(bound).includes('synthetic-private-key'));
    const remotePlugin = await call('/v1/resources', 'POST', { name: 'plugin-mcp', spec: { kind: 'plugin', name: 'remote', files: {
      'plugin.json': JSON.stringify({ name: 'remote', mcpServers: { service: { type: 'http', url: 'https://service.example/mcp', headers: { authorization: 'Bearer ${TOKEN}' } } } }),
    }, selection: ['remote:mcp:service'], mcp: { 'remote:mcp:service': { tools: [{ wireName: 'status', name: 'remote_status' }], credentialRequired: true } } } }, token);
    assert.equal(remotePlugin.status, 201, await remotePlugin.clone().text());
    const remote = await remotePlugin.json() as { id: string };
    assert.deepEqual(await (await call(`/v1/resources/${remote.id}/validate`, 'POST', undefined, token)).json(), { valid: true, tools: ['remote_status'] });
    assert.equal((await call(`/v1/resources/${remote.id}/publish`, 'POST', { visibility: 'private' }, token)).status, 201);
    const remoteAgent = await (await call('/v1/agents', 'POST', { name: 'remote', definition: { instructions: 'Use remote_status', resources: [{ id: remote.id, revision: 1 }] } }, token)).json() as { id: string };
    assert.equal((await call(`/v1/agents/${remoteAgent.id}/publish`, 'POST', { visibility: 'private' }, token)).status, 201);
    const model = await (await call('/v1/connections', 'POST', { name: 'model', protocol: 'openai-chat', baseURL: 'https://model.example/v1', model: 'test', apiKey: 'synthetic-model-key', capabilities: ['tools'] }, token)).json() as { id: string };
    const remoteInstance = await call('/v1/instances', 'POST', { name: 'default', agentId: remoteAgent.id, connectionId: model.id, resourceBindings: { [remote.id]: { 'remote:mcp:service': bound.id } } }, token);
    assert.equal(remoteInstance.status, 201, await remoteInstance.clone().text());
    assert.ok(!JSON.stringify(await remoteInstance.json()).includes('synthetic-private-key'));
    assert.equal((await call(`/v1/tool-connections/${bound.id}`, 'PATCH', { enabled: false }, token)).status, 200);
    assert.equal((await call('/v1/tool-connections', 'GET', undefined, token)).status, 200);
    const agent = p.agents.create(user.id, { name: 'noop', description: '', definition: { instructions: 'answer', inputSchema: { type: 'string' }, capabilities: [], resources: [] } });
    p.agents.publish(user.id, agent.id, 'private');
    const appToken = p.tokens.create(user.id, { name: 'application', agentIds: [agent.id], scopes: ['runs:write'], expiresInDays: 1 });
    assert.equal((await call('/v1/resources', 'GET', undefined, appToken.token)).status, 403);
    assert.equal((await call('/v1/tool-connections', 'GET', undefined, appToken.token)).status, 403);
    assert.equal((await call('/v1/plugins/inspect', 'POST', { files }, appToken.token)).status, 403);
    assert.equal((await call('/v1/extensions', 'GET', undefined, appToken.token)).status, 403);
  } finally { await p.close(); }
});
