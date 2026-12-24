import { chineseSamples } from './locales/zh-CN.samples';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { apiDocument } from '../api-document';
import { createPlatform } from './platform';
import { createApp } from './app';
import { authResponseSchema, type Agent, type Connection, type Instance, type Run, type ApiToken } from '@ganyx/contracts';
import type { z } from 'zod';

test('checked-in OpenAPI matches the real route registry and validates real API success/error responses', async () => {
  const document = await apiDocument();
  assert.deepEqual(JSON.parse(await readFile(new URL('../../../docs/openapi.json', import.meta.url), 'utf8')), document, 'run npm run api:generate after changing the API');
  const id = 'https://ganyx.example/openapi.json';
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv, { mode: 'fast' });
  ajv.addSchema({ ...document, $id: id });
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(3),
    decision: { endpoint: 'https://decision.example/v1/systemone', model: 'contract-decision', provider: 'Contract fixture', client: { async decide() { return { status: 'unavailable', reason: 'low_confidence' }; } } },
    executor: { async execute(_request, emit) { emit({ type: 'text_delta', delta: 'answer' }); return { text: 'answer', messages: [], usage: { inputTokens: 2, outputTokens: 1 } }; } } });
  const app = createApp(p);
  let token: string | undefined;
  const call = async <T = unknown>(method: string, pattern: string, body?: unknown, params: Record<string, string> = {}, expected = 200, overrideToken = token): Promise<T> => {
    const path = pattern.replace(/\{(\w+)\}/g, (_match, key) => params[key]!);
    const response = await app.request(path, { method, headers: { 'content-type': 'application/json', ...(overrideToken ? { authorization: `Bearer ${overrideToken}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.equal(response.status, expected, `${method} ${path}: ${await response.clone().text()}`);
    if (expected === 204) return undefined as T;
    const pointer = ['paths', pattern, method.toLowerCase(), 'responses', String(expected), 'content', 'application/json', 'schema'].map(part => part.replace(/~/g, '~0').replace(/\//g, '~1')).join('/');
    const validate = ajv.compile({ $ref: `${id}#/${pointer}` });
    const result = await response.json();
    assert.ok(validate(result), `${method} ${path}: ${ajv.errorsText(validate.errors)}`);
    return result as T;
  };
  try {
    await call('POST', '/v1/auth/register', { username: 'contract', password: 'contract-test-password' }, {}, 201);
    token = (await call<z.output<typeof authResponseSchema>>('POST', '/v1/auth/login', { username: 'contract', password: 'contract-test-password', mode: 'token' })).token;
    await call('GET', '/v1/auth/me');
    const policy = await call<{ id: string }>('GET', '/v1/decision-policy');
    const definition = { instructions: 'answer', inputSchema: { type: 'string' }, capabilities: [], resources: [] };
    const agent = await call<Agent>('POST', '/v1/agents', { name: 'contract', description: '', definition }, {}, 201);
    await call('PATCH', '/v1/agents/{id}', { description: 'draft update' }, { id: agent.id });
    await call('POST', '/v1/agents/{id}/publish', { visibility: 'public' }, { id: agent.id }, 201);
    await call('GET', '/v1/agents/{id}/revisions/{revision}', undefined, { id: agent.id, revision: '1' });
    await call('GET', '/v1/agents/{id}/revisions', undefined, { id: agent.id });
    await call('GET', '/v1/agents/{id}/grants', undefined, { id: agent.id });
    await call('GET', '/v1/agents');
    await call('POST', '/v1/agents/{id}/copy', { name: 'copy' }, { id: agent.id }, 201);
    const connection = await call<Connection>('POST', '/v1/connections', { name: 'test', model: 'model', protocol: 'openai-chat', baseURL: 'https://model.example/v1', apiKey: 'synthetic-contract-key', capabilities: [] }, {}, 201);
    await call('GET', '/v1/connections');
    await call('GET', '/v1/connections/{id}', undefined, { id: connection.id });
    const instance = await call<Instance>('POST', '/v1/instances', { name: 'default', agentId: agent.id, connectionId: connection.id, isDefault: true }, {}, 201);
    await call('GET', '/v1/instances');
    await call('GET', '/v1/instances/{id}', undefined, { id: instance.id });
    await call('PATCH', '/v1/instances/{id}', { name: 'renamed' }, { id: instance.id });
    const decisionRun = await call<Run>('POST', '/v1/runs', { selection: { instanceIds: [instance.id], context: 'A permitted task description',
      consent: { policyId: policy.id, dataSharing: true, cost: true }, fallbackInstanceId: instance.id }, input: 'with-decision', waitMs: 5000 });
    assert.equal(decisionRun.decision?.outcome, 'fallback');
    const asyncRun = await call<Run>('POST', '/v1/runs', { agent: agent.name, input: 'hello' }, {}, 202);
    await p.runs.wait(agent.ownerId, asyncRun.id);
    await call('GET', '/v1/runs/{id}', undefined, { id: asyncRun.id });
    await call('GET', '/v1/runs');
    await call('GET', '/v1/sessions');
    await call('GET', '/v1/sessions/{id}', undefined, { id: asyncRun.sessionId });
    await call('POST', '/v1/runs/{id}/cancel', undefined, { id: asyncRun.id });
    const config = { name:chineseSamples.application, instanceIds:[instance.id] };
    const application = await call<{id:string}>('POST','/v1/applications',config,{},201);
    await call('GET','/v1/applications');
    await call('GET','/v1/applications/{id}',undefined,{id:application.id});
    await call('PUT','/v1/applications/{id}',{...config,description:chineseSamples.review}, {id:application.id});
    const service = await call<{token:string}>('POST','/v1/tokens',{applicationId:application.id,name:'review',agentIds:[agent.id],scopes:['runs:write','runs:read']},{},201);
    const business = await call<Run>('POST','/v1/runs',{instanceId:instance.id,input:'business',waitMs:5000}, {}, 200, service.token);
    await call('GET','/v1/activity');
    await call('PATCH','/v1/sessions/{id}',{archived:true},{id:business.sessionId});
    const appToken = await call<{ token: string; item: ApiToken }>('POST', '/v1/tokens', { name: 'app', agentIds: [agent.id], scopes: ['runs:read'] }, {}, 201);
    await call('GET', '/v1/tokens');
    await call('GET', '/v1/connections', undefined, {}, 403, appToken.token);
    await call('DELETE', '/v1/tokens/{id}', undefined, { id: appToken.item.id }, 204);
    await call('GET', '/v1/runs', undefined, {}, 401, appToken.token);
    await call('GET', '/v1/agents/{id}', undefined, { id: 'private-or-absent' }, 404);
    await call('POST', '/v1/runs', { agent: agent.id, input: {} }, {}, 422);
    await call('POST', '/v1/runs', { agent: agent.id }, {}, 400);
    await call('PATCH', '/v1/connections/{id}', { apiKey: 'synthetic-rotated-key' }, { id: connection.id });
    await call('PATCH', '/v1/connections/{id}', { enabled: false }, { id: connection.id });
    await call('DELETE', '/v1/sessions/{id}', undefined, { id: asyncRun.sessionId }, 204);
    await call('POST', '/v1/auth/logout', undefined, {}, 204);
  } finally { await p.close(); }
});

test('malformed JSON is a client error, never a leaked framework exception or internal failure', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(3) });
  try {
    const response = await createApp(p).request('/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{broken' });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { code: 'invalid_request', message: 'Malformed request' } });
  } finally { await p.close(); }
});
