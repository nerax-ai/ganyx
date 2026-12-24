import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createPlatform } from './platform';
import { defineGiteaTools, defineWebhookNotification } from './connectors';

function reply(res: ServerResponse, value: string | { name: string; input: unknown }) {
  const delta = typeof value === 'string' ? { content: value } : { tool_calls: [{ index: 0, id: value.name, type: 'function', function: { name: value.name, arguments: JSON.stringify(value.input) } }] };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ id: 'reply', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: 'reply', model: 'fixture', choices: [{ delta: {}, finish_reason: typeof value === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
}

test('native Gitea publication and notifications use each caller credentials and require separate real write approvals', async () => {
  const comments: string[] = [], notifications: string[] = [], modelInputs: string[] = [], errors: unknown[] = [];
  const server = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const key = String(req.headers.authorization);
    if (req.url === '/api/v1/repos/team/service/pulls/7') {
      assert.equal(req.method, 'GET'); assert.match(key, /^token synthetic-(alice|bob)-gitea$/);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ number: 7, title: 'Fix issue', head: { sha: 'a'.repeat(40) } })); return;
    }
    if (req.url === '/api/v1/repos/team/service/issues/7/comments') {
      assert.equal(req.method, 'POST'); assert.match(key, /^token synthetic-(alice|bob)-gitea$/);
      assert.deepEqual(JSON.parse(raw), { body: 'Review found a missing bounds check.' });
      comments.push(key);
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 9, diagnostic: key.replace('token ', '') })); return;
    }
    if (req.url === '/notify') {
      assert.equal(req.method, 'POST'); assert.match(key, /^Bearer synthetic-(alice|bob)-notify$/);
      assert.deepEqual(JSON.parse(raw), { title: 'Review needs attention', body: 'The reviewed change has one finding.', data: { issue: 7 } });
      notifications.push(key); res.writeHead(204).end(); return;
    }
    assert.equal(req.url, '/v1/chat/completions');
    assert.match(key, /^Bearer synthetic-(alice|bob)-model$/);
    const body = JSON.parse(raw), messages = JSON.stringify(body.messages);
    modelInputs.push(messages);
    assert.ok(!/synthetic-(alice|bob)-(model|gitea|notify)/.test(messages), 'no model or tool credential may enter a model message, even when Gitea echoes its raw token');
    const tools = body.messages.filter((message: { role: string }) => message.role === 'tool');
    if (!tools.length) reply(res, { name: 'repo_get_pull_request', input: { path: { index: 7 } } });
    else if (tools.length === 1) reply(res, { name: 'repo_comment_issue', input: { path: { index: 7 }, body: { body: 'Review found a missing bounds check.' } } });
    else if (tools.length === 2 && /denied|rejected|approval/i.test(String(tools.at(-1).content))) reply(res, 'Publication was not authorized.');
    else if (tools.length === 2) reply(res, { name: 'notify', input: { body: { title: 'Review needs attention', body: 'The reviewed change has one finding.', data: { issue: 7 } } } });
    else reply(res, 'Published the review and sent the explicit notification.');
  })().catch(error => { errors.push(error); res.destroy(error); }); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-gitea-native-'));
  const p = createPlatform({ databasePath: ':memory:', masterKey: new Uint8Array(32).fill(3), publicOrigin: 'http://localhost', workspaceRoot: root, network: { allowedPrivateOrigins: [origin] } });
  try {
    const alice = await p.identity.createUser('alice', 'connector-test-password'), bob = await p.identity.createUser('bob', 'connector-test-password');
    const repo = await p.resources.create(alice.id, { name: 'repo', spec: defineGiteaTools({ name: 'repo', baseURL: origin, owner: 'team', repo: 'service', operations: ['getPullRequest', 'commentIssue'] }) });
    const notify = await p.resources.create(alice.id, { name: 'notification', spec: defineWebhookNotification({ name: 'notify', baseURL: origin, path: 'notify' }) });
    for (const resource of [repo, notify]) await p.resources.publish(alice.id, resource.id, 'public');
    const agent = p.agents.create(alice.id, { name: 'review-sample', description: '', definition: { instructions: 'Read and report a review. Publish and notify only after approval.', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [repo, notify].map(resource => ({ id: resource.id, revision: 1 })) } });
    p.agents.publish(alice.id, agent.id, 'public');
    const work = [alice, bob].map(user => {
      const model = p.connections.create(user.id, { name: 'fixture', protocol: 'openai-chat', baseURL: origin + '/v1', model: 'fixture', apiKey: `synthetic-${user.username}-model`, capabilities: ['tools'] });
      const repoBinding = p.toolConnections.create(user.id, { name: 'repo', origin, headers: { authorization: `token synthetic-${user.username}-gitea` } });
      const notifyBinding = p.toolConnections.create(user.id, { name: 'notify', origin, headers: { authorization: `Bearer synthetic-${user.username}-notify` } });
      const instance = p.instances.create(user.id, { agentId: agent.id, name: 'own-instance', connectionId: model.id, resourceBindings: { [repo.id]: repoBinding.id, [notify.id]: notifyBinding.id } });
      return { user, instance };
    });
    const denied = p.runs.create(alice.id, { instanceId: work[0]!.instance.id, input: 'review', timeoutMs: 5000 });
    assert.equal((await p.runs.wait(alice.id, denied.id, 5000)).status, 'succeeded');
    assert.equal(comments.length, 0); assert.equal(notifications.length, 0, 'default deny must prevent outbound side effects');
    await Promise.all(work.map(async item => {
      const run = p.runs.create(item.user.id, { instanceId: item.instance.id, input: 'review', approvalMode: 'interactive', timeoutMs: 10_000 });
      for (const toolName of ['repo_comment_issue', 'notify']) {
        let pending;
        for (let attempt = 0; attempt < 400; attempt++) {
          pending = p.runs.get(item.user.id, run.id).interaction;
          if (pending || !['queued', 'running'].includes(p.runs.get(item.user.id, run.id).status)) break;
          await delay(5);
        }
        assert.equal(pending?.context?.toolName, toolName, JSON.stringify({ run: p.runs.get(item.user.id, run.id), errors: errors.map(String) }));
        assert.equal(comments.filter(key => key.includes(item.user.username)).length, toolName === 'notify' ? 1 : 0);
        assert.equal(notifications.filter(key => key.includes(item.user.username)).length, 0);
        await p.runs.answerInteraction(item.user.id, run.id, { requestId: pending!.requestId, response: 'yes' });
      }
      const done = await p.runs.wait(item.user.id, run.id, 5000);
      assert.equal(done.status, 'succeeded', JSON.stringify({ done, errors: errors.map(String) }));
      assert.match(done.text!, /Published the review/);
      assert.throws(() => p.runs.get(item.user.id === alice.id ? bob.id : alice.id, run.id), { code: 'not_found' });
      assert.ok(!/synthetic-(alice|bob)-(model|gitea|notify)/.test(JSON.stringify(p.runs.events(item.user.id, run.id))));
    }));
    assert.deepEqual(comments.sort(), ['token synthetic-alice-gitea', 'token synthetic-bob-gitea']);
    assert.deepEqual(notifications.sort(), ['Bearer synthetic-alice-notify', 'Bearer synthetic-bob-notify']);
    assert.deepEqual(errors, []); assert.ok(modelInputs.length >= 10);
  } finally {
    await p.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true });
  }
});
