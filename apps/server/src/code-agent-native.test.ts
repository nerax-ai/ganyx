import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { createPlatform } from './platform';
import { createApp } from './app';
import { runWorker, type WorkerHandlers } from './worker-client';
import { defineExtensionResource } from './resource-authoring';
import { defineGiteaTools } from './connectors';
import { defineCodeAgents, codeWorkspaceActions } from './code-agent-examples';
import { codeRepositoryFixture } from '../../../tests/fixtures/code-repository';

type Call = { id: string; name: string; input: unknown };
type Message = { role: string; content?: string; tool_call_id?: string };
const reply = (res: ServerResponse, value: string | Call[]) => {
  const delta = typeof value === 'string' ? { content: value } : { tool_calls: value.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } })) };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ id: 'reply', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: 'reply', model: 'fixture', choices: [{ delta: {}, finish_reason: typeof value === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
};
const output = (message: Message) => { const result = JSON.parse(message.content!); return result.output ?? result; };

test('optional code Agents perform actual parallel review and approved Git fix/tests/push/PR through the ordinary native Run', { timeout: 25_000 }, async (t) => {
  const f = await codeRepositoryFixture(), errors: unknown[] = [], comments: string[] = [], pulls: { head: string; base: string }[] = [];
  let parentStep = 0;
  const childFirstRequests: { res: ServerResponse; label: string }[] = [];
  const reviewReport = 'Correctness: add.mjs:1 subtracts instead of adding. Security: no additional concrete finding in the inspected diff.';
  const token = 'synthetic-code-worker-token-at-least-32-characters', stop = new AbortController();
  const upstream = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.url?.startsWith('/api/v1/')) {
      assert.equal(req.headers.authorization, 'token synthetic-code-gitea');
      res.setHeader('content-type', 'application/json');
      if (req.url.endsWith('/pulls/7')) return res.end(JSON.stringify({ number: 7, title: 'Arithmetic change', head: { sha: f.baseCommit } }));
      if (req.url.endsWith('/pulls/7.diff')) { res.setHeader('content-type', 'text/plain'); return res.end('diff --git a/add.mjs b/add.mjs\n--- a/add.mjs\n+++ b/add.mjs\n@@ -1 +1 @@\n-export const add = (a, b) => a + b;\n+export const add = (a, b) => a - b;\n'); }
      if (req.url.endsWith('/issues/8')) return res.end(JSON.stringify({ number: 8, title: 'add(2,3) should be 5', body: 'The current subtraction returns -1.' }));
      if (req.url.endsWith('/issues/7/comments')) {
        const body = JSON.parse(raw); assert.match(body.body, new RegExp(f.baseCommit)); assert.match(body.body, /add.mjs:1/);
        comments.push(body.body); res.statusCode = 201; return res.end('{"id":1}');
      }
      assert.equal(req.url, '/api/v1/repos/team/service/pulls'); assert.equal(req.method, 'POST');
      const body = JSON.parse(raw); assert.equal(body.base, 'main');
      const commit = await f.git(f.remote, ['rev-parse', `refs/heads/${body.head}`]);
      assert.equal(await f.git(f.remote, ['show', `${commit}:add.mjs`]), 'export const add = (a, b) => a + b;');
      assert.equal(await f.git(f.remote, ['rev-parse', `${commit}^`]), f.baseCommit);
      pulls.push(body); res.statusCode = 201; return res.end(JSON.stringify({ number: 9, html_url: 'https://git.example.invalid/team/service/pulls/9' }));
    }
    assert.equal(req.url, '/v1/chat/completions'); assert.equal(req.headers.authorization, 'Bearer synthetic-code-model');
    const body = JSON.parse(raw) as { model: string; messages: Message[] };
    const text = JSON.stringify(body.messages), tools = body.messages.filter(message => message.role === 'tool'), last = tools.at(-1);
    assert.ok(!text.includes('synthetic-code-'), 'no credential may enter the model context');
    if (text.includes('You are a sub-agent')) {
      const label = text.includes('security-check') ? 'security' : 'correctness';
      if (!last) {
        childFirstRequests.push({ res, label });
        if (childFirstRequests.length === 2) for (const pending of childFirstRequests)
          reply(pending.res, [{ id: `child-${pending.label}`, name: 'repo_get_pull_request_diff', input: { path: { index: 7 } } }]);
      } else { assert.match(last.content!, /add.mjs/); reply(res, label === 'correctness' ? 'Correctness: add.mjs:1 subtracts instead of adding.' : 'Security: no additional concrete finding in the inspected diff.'); }
      return;
    }
    if (body.model === 'review-fixture') {
      switch (parentStep++) {
        case 0: return reply(res, [{ id: 'snapshot', name: 'repo_get_pull_request', input: { path: { index: 7 } } }, { id: 'diff', name: 'repo_get_pull_request_diff', input: { path: { index: 7 } } }]);
        case 1:
          assert.match(text, new RegExp(f.baseCommit)); assert.match(text, /add.mjs/);
          return reply(res, ['correctness', 'security'].map(label => ({ id: label, name: 'agent', input: { prompt: `${label}-check: inspect PR 7 diff and report concrete evidence.`, description: label, run_in_background: true } })));
        case 2: return reply(res, 'Waiting for the actual child results.');
        case 3:
          assert.match(text, /The background sub-agents have completed/); assert.match(text, /subtracts instead of adding/); assert.match(text, /no additional concrete finding/);
          return reply(res, [{ id: 'recheck', name: 'repo_get_pull_request', input: { path: { index: 7 } } }]);
        case 4:
          assert.equal(output(last!).head.sha, f.baseCommit);
          return reply(res, [{ id: 'review-artifact', name: 'save_artifact', input: { name: 'review.md', mediaType: 'text/markdown', content: `${f.baseCommit}\n${reviewReport}` } }]);
        case 5: return reply(res, [{ id: 'publish-review', name: 'repo_comment_issue', input: { path: { index: 7 }, body: { body: `${f.baseCommit}\n${reviewReport}` } } }]);
        default: return reply(res, reviewReport);
      }
    }
    assert.equal(body.model, 'fixbug-fixture');
    if (!last) return reply(res, [{ id: 'issue', name: 'repo_get_issue', input: { path: { index: 8 } } }, { id: 'source', name: 'inspect_code', input: {} }]);
    if (last.tool_call_id === 'source') {
      assert.equal(output(last).baseCommit, f.baseCommit); assert.match(output(last).files['add.mjs'], /a - b/);
      return reply(res, [{ id: 'patch', name: 'test_and_push_patch', input: { baseCommit: f.baseCommit, patch: f.patch() } }]);
    }
    if (last.tool_call_id === 'patch') {
      if (last.content === 'Tool test_and_push_patch was not approved.') return reply(res, 'Patch was not approved; no code was published.');
      const actual = output(last); assert.equal(actual.status, 'pushed'); assert.equal(actual.checks[0].exitCode, 0);
      return reply(res, [{ id: 'pr', name: 'repo_create_pull_request', input: { body: { head: actual.branch, base: 'main', title: 'Fix arithmetic regression', body: `Fixes #8. Base ${f.baseCommit}, commit ${actual.commit}; actual fixed check exited 0.` } } }]);
    }
    if (last.tool_call_id === 'pr') {
      assert.equal(output(last).number, 9);
      return reply(res, [{ id: 'fix-artifact', name: 'save_artifact', input: { name: 'fix.md', mediaType: 'text/markdown', content: JSON.stringify({ evidence: tools.map(tool => output(tool)) }) } }]);
    }
    reply(res, 'Actual regression check passed; new branch and PR 9 created.');
  })().catch(error => { errors.push(error); res.destroy(error); }); });
  t.after(async () => { upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); await f.close(); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const address = upstream.address(); assert.ok(address && typeof address !== 'string'); const origin = `http://127.0.0.1:${address.port}`;
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(7), workspaceRoot: f.root,
    network: { allowedPrivateOrigins: [origin] }, workers: { actions: codeWorkspaceActions, workers: [{ id: 'code', token, actions: codeWorkspaceActions.map(action => action.id) }], leaseTtlMs: 2000 } });
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: createApp(p).fetch }); await once(server, 'listening');
  const port = server.address(); assert.ok(port && typeof port !== 'string');
  const handlers: WorkerHandlers = Object.fromEntries(codeWorkspaceActions.map(action => [action.id, f.handler(action.id)]));
  const worker = runWorker({ url: `http://127.0.0.1:${port.port}`, token, signal: stop.signal, handlers });
  try {
    const alice = await p.identity.createUser('code-alice', 'code-agent-native-password'), bob = await p.identity.createUser('code-bob', 'code-agent-native-password');
    const repository = await p.resources.create(alice.id, { name: 'repo', spec: defineGiteaTools({ name: 'repo', baseURL: origin, owner: 'team', repo: 'service', operations: ['getPullRequest', 'getPullRequestDiff', 'getIssue', 'commentIssue', 'createPullRequest'] }) });
    const resource = async (pluginId: string, names: string[]) => {
      const native = p.extensions.list().find(extension => extension.pluginId === pluginId); assert.ok(native);
      return await p.resources.create(alice.id, { name: names[0]!, spec: defineExtensionResource({ pluginId, version: native.version, contributions: names.map(name => ({ use: `${pluginId}/${name}` })) }) });
    };
    const workspace = await resource('@ganyx-worker/actions', codeWorkspaceActions.map(action => action.id)), artifacts = await resource('@ganyx-artifacts/storage', ['save_artifact']);
    for (const item of [repository, workspace, artifacts]) await p.resources.publish(alice.id, item.id, 'private');
    const definitions = defineCodeAgents({ repository: { id: repository.id, revision: 1 }, workspace: { id: workspace.id, revision: 1 }, artifacts: { id: artifacts.id, revision: 1 } });
    const binding = p.toolConnections.create(alice.id, { name: 'repo', origin, headers: { authorization: 'token synthetic-code-gitea' } });
    const instances = Object.fromEntries(Object.entries(definitions).map(([name, definition]) => {
      const agent = p.agents.create(alice.id, { name, description: 'Optional code sample', definition }); p.agents.publish(alice.id, agent.id, 'private');
      const model = p.connections.create(alice.id, { name, model: `${name}-fixture`, protocol: 'openai-chat', baseURL: origin + '/v1', apiKey: 'synthetic-code-model', capabilities: ['tools'] });
      return [name, p.instances.create(alice.id, { agentId: agent.id, connectionId: model.id, name: 'default', resourceBindings: { [repository.id]: binding.id } })];
    }));
    const approve = async (runId: string, toolName: string) => {
      let interaction;
      for (let n = 0; n < 1500; n++) {
        const current = p.runs.get(alice.id, runId); interaction = current.interaction;
        if (interaction || !['queued', 'running'].includes(current.status)) break;
        await delay(5);
      }
      assert.equal(interaction?.context?.toolName, toolName, JSON.stringify({ run: p.runs.get(alice.id, runId), errors: errors.map(String) }));
      await assert.rejects(p.runs.answerInteraction(bob.id, runId, { requestId: interaction!.requestId, response: 'yes' }), { code: 'not_found' });
      await p.runs.answerInteraction(alice.id, runId, { requestId: interaction!.requestId, response: 'yes' });
    };
    const before = await f.refs();
    const denied = p.runs.create(alice.id, { instanceId: instances.fixbug!.id, input: { issue: 8 }, timeoutMs: 10_000 });
    assert.equal((await p.runs.wait(alice.id, denied.id, 10_000)).status, 'succeeded', JSON.stringify({ errors: errors.map(String), events: p.runs.events(alice.id, denied.id) }));
    assert.equal(await f.refs(), before); assert.equal(pulls.length, 0);
    const review = p.runs.create(alice.id, { instanceId: instances.review!.id, input: { pullRequest: 7 }, approvalMode: 'interactive', maxTotalTokens: 32_000, timeoutMs: 15_000 });
    await approve(review.id, 'save_artifact'); await approve(review.id, 'repo_comment_issue');
    const reviewed = await p.runs.wait(alice.id, review.id, 5000);
    assert.equal(reviewed.status, 'succeeded', JSON.stringify({ reviewed, errors: errors.map(String) }));
    assert.equal(childFirstRequests.length, 2); assert.equal(comments.length, 1); assert.equal(await f.refs(), before);
    const reviewEvents = p.runs.events(alice.id, review.id);
    assert.equal(reviewEvents.filter(event => event.type === 'agent_completed').length, 2);
    const report = (await p.artifacts.list(alice.id, review.id))[0]!;
    assert.match(Buffer.from((await p.artifacts.get(alice.id, review.id, report.artifactId)).contentBase64, 'base64').toString(), /subtracts instead of adding/);
    const fix = p.runs.create(alice.id, { instanceId: instances.fixbug!.id, input: { issue: 8 }, approvalMode: 'interactive', timeoutMs: 15_000 });
    await approve(fix.id, 'test_and_push_patch'); await approve(fix.id, 'repo_create_pull_request'); await approve(fix.id, 'save_artifact');
    const fixed = await p.runs.wait(alice.id, fix.id, 5000);
    assert.equal(fixed.status, 'succeeded', JSON.stringify({ fixed, errors: errors.map(String) }));
    assert.equal(pulls.length, 1); assert.equal(await f.git(f.remote, ['rev-parse', 'main']), f.baseCommit);
    const fixReport = (await p.artifacts.list(alice.id, fix.id))[0]!;
    const saved = await p.artifacts.get(alice.id, fix.id, fixReport.artifactId);
    assert.match(Buffer.from(saved.contentBase64, 'base64').toString(), /pushed/);
    assert.throws(() => p.runs.get(bob.id, fix.id), { code: 'not_found' });
    await assert.rejects(p.artifacts.get(bob.id, fix.id, fixReport.artifactId), { code: 'not_found' });
    assert.deepEqual(errors, []);
  } finally {
    stop.abort(); await worker; await p.close(); if ('closeAllConnections' in server) server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
