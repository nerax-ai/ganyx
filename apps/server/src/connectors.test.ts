import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { defineGiteaTools, defineWebhookNotification, type GiteaOperation } from './connectors';
import { resourceTools } from './resource-authoring';
import { createHttpTool } from './http-tools';
import { noopLogger } from '@nerax-ai/logger';

const context = () => ({ sessionId: 'session', toolCallId: 'call', workingDirectory: '/unused', logger: noopLogger, signal: new AbortController().signal });

test('merge authoring is disabled unless the caller explicitly verified the Gitea server head guard', () => {
  assert.throws(() => defineGiteaTools({ name: 'repo', baseURL: 'https://git.example.com', owner: 'team', repo: 'service', operations: ['mergePullRequest'] }), { code: 'invalid_connector' });
});

test('Gitea authoring produces only selected native OpenAPI operations for one fixed repository', () => {
  const spec = defineGiteaTools({ name: 'repo', baseURL: 'https://git.example.com', owner: 'team', repo: 'service',
    operations: ['getPullRequest', 'getPullRequestDiff', 'createPullRequest', 'mergePullRequest'], headGuardVerified: true });
  assert.equal(spec.kind, 'openapi');
  assert.equal(spec.baseURL, 'https://git.example.com/api/v1/repos/team/service');
  const tools = resourceTools(spec);
  assert.deepEqual(tools.map(tool => [tool.spec.name, tool.spec.sideEffects]), [
    ['repo_get_pull_request', 'read'], ['repo_get_pull_request_diff', 'read'], ['repo_create_pull_request', 'write'], ['repo_merge_pull_request', 'write'],
  ]);
  assert.equal(tools[3]!.spec.inputSchema.type, 'object');
  for (const owner of ['..', 'a/b', 'a%2fb', 'a\\b', '', 'a?query']) assert.throws(() => defineGiteaTools({ name: 'repo', baseURL: 'https://git.example.com', owner, repo: 'service', operations: ['getPullRequest'] }));
  for (const operations of [[], ['getPullRequest', 'getPullRequest'], ['unreviewedOperation']])
    assert.throws(() => defineGiteaTools({ name: 'repo', baseURL: 'https://git.example.com', owner: 'team', repo: 'service', operations: operations as ['getPullRequest'] }));
  assert.throws(() => defineGiteaTools({ name: 'repo', baseURL: 'https://secret@git.example.com', owner: 'team', repo: 'service', operations: ['getPullRequest'] }));
  const other = defineGiteaTools({ name: 'other', baseURL: 'https://git.example.com', owner: 'another', repo: 'repo', operations: ['getIssue'] });
  assert.equal(other.baseURL, 'https://git.example.com/api/v1/repos/another/repo');
  assert.deepEqual(resourceTools(spec).map(tool => tool.spec.name), tools.map(tool => tool.spec.name), 'authoring a second resource cannot mutate the first');
});

test('the complete declared Gitea subset compiles through the existing OpenAPI compiler without special runtime paths', () => {
  const operations: GiteaOperation[] = ['getPullRequest', 'getPullRequestDiff', 'listPullRequestFiles', 'listPullRequestCommits',
    'listPullRequestReviews', 'listReviewComments', 'getIssue', 'listIssueComments', 'getCommitStatus', 'listLabels',
    'createPullRequest', 'commentIssue', 'addIssueLabels', 'setCommitStatus', 'mergePullRequest'];
  const tools = resourceTools(defineGiteaTools({ name: 'repo', baseURL: 'https://git.example.com/gitea/', owner: 'team', repo: 'service', operations, headGuardVerified: true }));
  assert.equal(tools.length, 15);
  assert.ok(tools.every(tool => tool.spec.baseURL === 'https://git.example.com/gitea/api/v1/repos/team/service' && tool.spec.credentialRequired));
  assert.equal(tools.filter(tool => tool.spec.sideEffects === 'read').length, 10);
  assert.equal(tools.filter(tool => tool.spec.sideEffects === 'write').length, 5);
});

test('Gitea REST and notification definitions execute via existing bounded HTTP transport, credentials and response validation', async () => {
  const received: { method?: string; url?: string; key?: string; body: unknown }[] = [];
  let merges = 0;
  const server = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    received.push({ method: req.method, url: req.url, key: req.headers.authorization, body });
    if (req.url === '/api/v1/repos/team/service/pulls/7.diff') { res.end('diff --git a/a.ts b/a.ts\n+fixed'); return; }
    if (req.url === '/notify') { res.writeHead(204).end(); return; }
    if (req.url?.endsWith('/merge')) {
      if (body.head_commit_id !== 'a'.repeat(40)) { res.writeHead(409).end('head changed'); return; }
      merges++; res.writeHead(200).end(); return;
    }
    if (req.method === 'POST') res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 9, number: 8, html_url: 'https://git.example/team/service/pulls/8' }));
    else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ number: 7, title: 'Fix', head: { sha: 'a'.repeat(40) } }));
  })().catch(error => res.destroy(error)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const spec = defineGiteaTools({ name: 'repo', baseURL: origin, owner: 'team', repo: 'service',
    operations: ['getPullRequest', 'getPullRequestDiff', 'createPullRequest', 'mergePullRequest'], headGuardVerified: true });
  let authorized = 0;
  const tool = (operation: ReturnType<typeof resourceTools>[number]) => createHttpTool({
    resourceId: 'resource', revision: 1, name: 'resource', description: '', createdAt: Date.now(), digest: '0'.repeat(64), revoked: false, spec: operation.spec,
    binding: { id: 'connection', revision: 1, origin, headers: { authorization: 'token synthetic-gitea-key' } },
  }, { allowedPrivateOrigins: [origin] }, () => { authorized++; }, operation.request);
  const execute = (name: string, input: Record<string, unknown>) => {
    const operation = resourceTools(spec).find(operation => operation.spec.name === name); assert.ok(operation);
    return tool(operation).execute(input, context());
  };
  try {
    assert.equal((await execute('repo_get_pull_request', { path: { index: 7 } })).success, true);
    assert.deepEqual(await execute('repo_get_pull_request_diff', { path: { index: 7 } }), { success: true, output: 'diff --git a/a.ts b/a.ts\n+fixed' });
    assert.equal((await execute('repo_create_pull_request', { body: { head: 'fix/7', base: 'main', title: 'Fix issue 7', body: 'Verified patch' } })).success, true);
    const count = received.length;
    assert.equal((await execute('repo_merge_pull_request', { path: { index: 7 }, body: { Do: 'squash' } })).success, false, 'an expected head SHA is mandatory');
    assert.equal(received.length, count);
    assert.equal((await execute('repo_merge_pull_request', { path: { index: 7 }, body: { Do: 'squash', head_commit_id: 'b'.repeat(40) } })).success, false, 'a vendor head conflict is a tool failure, not an automatic retry');
    assert.equal(merges, 0);
    assert.deepEqual(await execute('repo_merge_pull_request', { path: { index: 7 }, body: { Do: 'squash', head_commit_id: 'a'.repeat(40) } }), { success: true, output: null });
    assert.equal(merges, 1);
    const notification = resourceTools(defineWebhookNotification({ name: 'notify', baseURL: origin, path: 'notify' }))[0]!;
    assert.equal(notification.spec.sideEffects, 'write');
    assert.deepEqual(await tool(notification).execute({ body: { title: 'Review needs attention', body: 'Two findings', data: { runId: 'run-7' } } }, context()), { success: true, output: null });
    assert.deepEqual(received.map(item => [item.method, item.url]), [
      ['GET', '/api/v1/repos/team/service/pulls/7'], ['GET', '/api/v1/repos/team/service/pulls/7.diff'],
      ['POST', '/api/v1/repos/team/service/pulls'], ['POST', '/api/v1/repos/team/service/pulls/7/merge'], ['POST', '/api/v1/repos/team/service/pulls/7/merge'], ['POST', '/notify'],
    ]);
    assert.ok(received.every(item => item.key === 'token synthetic-gitea-key'));
    assert.ok(received.every(item => !JSON.stringify(item.body).includes('synthetic-gitea-key')));
    assert.ok(authorized >= received.length * 2);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
