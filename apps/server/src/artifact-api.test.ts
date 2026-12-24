import { chineseSamples } from './locales/zh-CN.samples';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { createPlatform, type Platform } from './platform';
import { createApp } from './app';

test('artifact HTTP enforces Run owner and token Agent scope; downloads are attachments, never same-origin active content', async () => {
  let p: Platform;
  p = createPlatform({ databasePath: ':memory:', masterKey: new Uint8Array(32).fill(11), publicOrigin: 'https://ganyx.example', executor: {
    async execute(request) {
      await p.artifacts.create(request.sessionId, { name: `${chineseSamples.report}.html`, mediaType: 'text/html', contentBase64: Buffer.from('<script>fetch("/v1/auth/me")</script><p>report</p>').toString('base64') }, 'fixture');
      return { text: 'saved', messages: [] };
    },
  } });
  try {
    const app = createApp(p), alice = await p.identity.createUser('alice', 'artifact-test-password'), bob = await p.identity.createUser('bob', 'artifact-test-password');
    const aliceToken = p.identity.createSession(alice.id).token, bobToken = p.identity.createSession(bob.id).token;
    const agent = p.agents.create(alice.id, { name: 'report', description: '', definition: { instructions: 'report', inputSchema: { type: 'string' }, resources: [], capabilities: [] } });
    p.agents.publish(alice.id, agent.id, 'public');
    const model = p.connections.create(bob.id, { name: 'model', baseURL: 'https://example.com/v1', protocol: 'openai-chat', model: 'fixture', apiKey: 'synthetic-artifact-key', capabilities: [] });
    const instance = p.instances.create(bob.id, { name: 'default', agentId: agent.id, connectionId: model.id });
    const run = p.runs.create(bob.id, { instanceId: instance.id, input: 'report' });
    assert.equal((await p.runs.wait(bob.id, run.id)).status, 'succeeded');
    const call = (path: string, token = bobToken, method = 'GET') => app.request(path, { method, headers: { authorization: `Bearer ${token}` } });
    const prefix = `/v1/runs/${run.id}/artifacts`;
    const response = await call(prefix); assert.equal(response.status, 200);
    const list = await response.json(), item = list.items[0]; assert.ok(item);
    assert.equal(list.items.length, 1); assert.equal(item.name, `${chineseSamples.report}.html`); assert.equal(item.trust, 'untrusted');
    const document = await (await app.request('/openapi.json')).json(), ajv = new Ajv2020({ strict: false }); addFormats(ajv);
    ajv.addSchema({ ...document, $id: 'https://schema.example/api' });
    for (const [pattern, suffix] of [
      ['/v1/runs/{id}/artifacts', ''], ['/v1/runs/{id}/artifacts/{artifactId}', `/${item.artifactId}`], ['/v1/runs/{id}/artifacts/{artifactId}/preview', `/${item.artifactId}/preview`],
    ]) {
      const reply = await call(prefix + suffix), body = await reply.json(); assert.equal(reply.status, 200);
      const validate = ajv.compile({ $ref: `https://schema.example/api#/paths/${pattern!.replace(/~/g, '~0').replace(/\//g, '~1')}/get/responses/200/content/application~1json/schema` });
      assert.ok(validate(body), ajv.errorsText(validate.errors));
    }
    const content = await call(`${prefix}/${item.artifactId}/content`);
    assert.equal(content.status, 200); assert.equal(content.headers.get('content-type'), 'application/octet-stream');
    assert.match(content.headers.get('content-disposition')!, /^attachment;/); assert.match(content.headers.get('content-disposition')!, /filename\*=UTF-8''%/);
    assert.match(content.headers.get('content-security-policy')!, /sandbox/); assert.equal(content.headers.get('x-content-type-options'), 'nosniff');
    assert.match(await content.text(), /<script>/, 'download preserves bytes but does not execute them');
    const preview = await (await call(`${prefix}/${item.artifactId}/preview`)).json();
    assert.ok(!preview.content.includes('<script>')); assert.equal(preview.sandbox.allowScripts, false);
    for (const suffix of ['', `/${item.artifactId}`, `/${item.artifactId}/preview`, `/${item.artifactId}/content`]) {
      assert.equal((await call(prefix + suffix, aliceToken)).status, 404, 'definition author cannot read another user artifacts');
      assert.equal((await app.request(prefix + suffix)).status, 401);
    }
    const allowed = p.tokens.create(bob.id, { name: 'reader', agentIds: [agent.id], scopes: ['runs:read'], expiresInDays: 1 });
    assert.equal((await call(prefix, allowed.token)).status, 200);
    assert.equal((await call(`${prefix}/${item.artifactId}/content`, allowed.token)).status, 200);
    assert.equal((await call(`${prefix}/${item.artifactId}`, allowed.token, 'DELETE')).status, 403);
    const wrongAgent = p.agents.copy(bob.id, agent.id, 'different'); p.agents.publish(bob.id, wrongAgent.id, 'private');
    const denied = p.tokens.create(bob.id, { name: 'wrong-agent', agentIds: [wrongAgent.id], scopes: ['runs:read'], expiresInDays: 1 });
    assert.equal((await call(prefix, denied.token)).status, 404, 'Agent allowlist follows the existing non-disclosure contract');
    p.tokens.revoke(bob.id, allowed.item.id);
    assert.equal((await call(prefix, allowed.token)).status, 401);
    assert.equal((await app.request(`${prefix}/${item.artifactId}`, { method: 'DELETE', headers: { cookie: `__Host-ganyx_session=${bobToken}`, origin: 'https://ganyx.example' } })).status, 403);
    assert.equal((await call(`${prefix}/${item.artifactId}`, aliceToken, 'DELETE')).status, 404);
    assert.equal((await call(`${prefix}/${item.artifactId}`, bobToken, 'DELETE')).status, 204);
    assert.equal((await call(`${prefix}/${item.artifactId}/content`)).status, 404);
    assert.deepEqual((await (await call(prefix)).json()).items, []);
  } finally { await p.close(); }
});
