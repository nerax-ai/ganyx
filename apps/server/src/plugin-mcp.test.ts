import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createPlatform } from './platform';
import { inspectPluginFiles } from './plugin-resources';

const files = (first: string, second: string, extra: Record<string, unknown> = {}) => ({
  '.claude-plugin/plugin.json': JSON.stringify({ name: 'ops', version: '1.0.0' }),
  '.mcp.json': JSON.stringify({ mcpServers: {
    first: { type: 'http', url: first, headers: { Authorization: 'Bearer ${CALLER_TOKEN}' }, ...extra },
    second: { type: 'sse', url: second },
  } }),
});
const selection = ['ops:mcp:first', 'ops:mcp:second'];
const mcp = {
  'ops:mcp:first': { tools: [{ wireName: 'status', name: 'first_status' }], credentialRequired: true },
  'ops:mcp:second': { tools: [{ wireName: 'status', name: 'second_status' }], credentialRequired: true },
};

test('standard Plugin MCP admission requires selected remote services, explicit tools and caller-owned bindings', async () => {
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(9) });
  try {
    const owner = await p.identity.createUser('owner', 'plugin-mcp-test-password'), guest = await p.identity.createUser('guest', 'plugin-mcp-test-password');
    const spec = { kind: 'plugin', name: 'ops', files: files('https://first.example/mcp', 'https://second.example/sse'), selection, mcp };
    const catalog = await inspectPluginFiles(spec.files);
    assert.ok(catalog.resources.filter(item => item.kind === 'mcp').every(item => item.selectable));
    const resource = await p.resources.create(owner.id, { name: 'ops', spec });
    await p.resources.publish(owner.id, resource.id, 'public');
    assert.deepEqual((await p.resources.validate(owner.id, resource.id)).tools, ['first_status', 'second_status']);
    const first = p.toolConnections.create(guest.id, { name: 'first', origin: 'https://first.example', headers: { authorization: 'Bearer guest-first' } });
    const second = p.toolConnections.create(guest.id, { name: 'second', origin: 'https://second.example', headers: { authorization: 'Bearer guest-second' } });
    const references = [{ id: resource.id, revision: 1 }], bindings = { [resource.id]: { 'ops:mcp:first': first.id, 'ops:mcp:second': second.id } };
    assert.equal(p.resources.resolve(guest.id, references, bindings).length, 1);
    assert.throws(() => p.resources.resolve(owner.id, references, bindings), { code: 'not_found' });
    assert.throws(() => p.resources.resolve(guest.id, references, {}), /bind|connection/i);
    assert.throws(() => p.resources.resolve(guest.id, references, { [resource.id]: first.id }), /bind|connection/i);
    assert.throws(() => p.resources.resolve(guest.id, [{ ...references[0]!, selection: ['ops:mcp:first'] }], bindings), /bind|connection/i);
    const narrowed = p.resources.resolve(guest.id, [{ ...references[0]!, selection: ['ops:mcp:first'] }], { [resource.id]: { 'ops:mcp:first': first.id } });
    assert.deepEqual(Object.keys((narrowed[0]!.spec as { mcp: object }).mcp), ['ops:mcp:first']);
    const invalid = [
      { mcp: {} }, { mcp: { ...mcp, 'ops:mcp:unknown': mcp['ops:mcp:first'] } },
      { mcp: { ...mcp, 'ops:mcp:first': { ...mcp['ops:mcp:first'], credentialRequired: false } } },
      { mcp: { ...mcp, 'ops:mcp:second': { tools: [{ wireName: 'status', name: 'first_status' }] } } },
      { files: files('https://first.example/mcp', 'https://second.example/sse', { headers: { Authorization: 'Bearer AUTHOR_SECRET' } }) },
      { files: files('https://first.example/mcp', 'https://second.example/sse', { type: 'stdio', command: 'sh', url: undefined }) },
      { files: files('https://first.example/mcp', 'https://second.example/sse', { env: { SECRET: 'host-env' } }) },
      { files: files('https://${HOST}/mcp', 'https://second.example/sse') },
    ];
    for (const delta of invalid) await assert.rejects(() => p.resources.create(owner.id, { name: 'invalid', spec: { ...spec, ...delta } }));
    assert.equal(p.resources.page(owner.id).items.length, 1);
  } finally { await p.close(); }
});

async function fixture(delayMs = 0) {
  const calls: { service: string; key: string }[] = [], models: { tools: { function: { name: string } }[] }[] = [], servers: Server[] = [], activated: string[] = [];
  const http = new Map<string, StreamableHTTPServerTransport>(), sse = new Map<string, SSEServerTransport>();
  const sdk = (service: string, key: string) => {
    const server = new Server({ name: service, version: '1' }, { capabilities: { tools: {} } }); servers.push(server);
    activated.push(service);
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
      { name: 'status', description: 'Read status', inputSchema: { type: 'object', additionalProperties: false } },
      { name: 'unselected', inputSchema: { type: 'object' } },
    ] }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
      assert.equal(request.params.name, 'status'); calls.push({ service, key });
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      return { content: [{ type: 'text', text: `STATUS ${service} ${key}` }] };
    });
    return server;
  };
  const listener = createServer((request, response) => { void (async () => {
    const url = new URL(request.url!, 'http://fixture'), key = request.headers.authorization ?? '';
    if (url.pathname === '/v1/chat/completions') {
      let raw = ''; for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw); models.push(body);
      assert.ok(!JSON.stringify(body).includes('private-key'));
      const names = body.tools.map((tool: { function: { name: string } }) => tool.function.name).sort();
      assert.ok(names.length > 0 && names.every((name: string) => ['first_status', 'second_status', 'standalone_status'].includes(name)));
      const toolResults = body.messages.filter((message: { role: string }) => message.role === 'tool').length;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`);
      if (toolResults < names.length) {
        frame({ id: 'call', choices: [{ delta: { tool_calls: [{ index: 0, id: `call-${toolResults}`, type: 'function', function: { name: names[toolResults], arguments: '{}' } }] }, finish_reason: null }] });
        frame({ id: 'call', choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
      } else {
        frame({ id: 'answer', choices: [{ delta: { content: 'both checked' }, finish_reason: null }] });
        frame({ id: 'answer', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } });
      }
      response.end('data: [DONE]\n\n'); return;
    }
    if (url.pathname === '/first') {
      let transport = http.get(String(request.headers['mcp-session-id'] ?? ''));
      if (!transport && request.method === 'POST') {
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), onsessioninitialized: id => { http.set(id, transport!); } });
        await sdk('first', key).connect(transport);
      }
      if (transport) { await transport.handleRequest(request, response); return; }
    }
    if (url.pathname === '/second' && request.method === 'GET') {
      const transport = new SSEServerTransport('/messages', response); sse.set(transport.sessionId, transport);
      await sdk('second', key).connect(transport); return;
    }
    if (url.pathname === '/messages' && request.method === 'POST') {
      const transport = sse.get(url.searchParams.get('sessionId')!);
      if (transport) { await transport.handlePostMessage(request, response); return; }
    }
    response.writeHead(404); response.end();
  })().catch(error => response.destroy(error)); });
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const address = listener.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-plugin-mcp-'));
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(9), workspaceRoot: root,
    network: { allowedPrivateOrigins: [origin] }, mcpReadTools: { [origin + '/first']: ['status'], [origin + '/second']: ['status'] } });
  const close = async () => {
    try { await p.close(); } finally {
      await Promise.all(servers.map(server => server.close())); listener.closeAllConnections();
      await new Promise<void>(resolve => listener.close(() => resolve())); await rm(root, { recursive: true, force: true });
    }
  };
  try {
    const author = await p.identity.createUser('author', 'plugin-mcp-test-password');
    const resource = await p.resources.create(author.id, { name: 'ops', spec: { kind: 'plugin', name: 'ops', files: files(origin + '/first', origin + '/second'), selection, mcp } });
    await p.resources.publish(author.id, resource.id, 'public');
    const agent = p.agents.create(author.id, { name: 'ops', description: '', definition: { instructions: 'Check both services.', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(author.id, agent.id, 'public');
    return { p, author, resource, agent, calls, models, activated, root, origin, close,
      run(owner: string, prefix: string, options: { wrongOrigin?: boolean; missingHeader?: boolean; agentId?: string; services?: string[] } = {}) {
        const model = p.connections.create(owner, { name: 'model', protocol: 'openai-chat', model: 'fixture', baseURL: origin + '/v1', apiKey: 'synthetic-model-key', capabilities: ['tools'] });
        const first = p.toolConnections.create(owner, { name: 'first', origin: options.wrongOrigin ? 'https://other.example' : origin,
          headers: options.missingHeader ? { 'x-wrong-header': `${prefix}-first-private-key` } : { authorization: `${prefix}-first-private-key` } });
        const second = p.toolConnections.create(owner, { name: 'second', origin, headers: { authorization: `${prefix}-second-private-key` } });
        const bindings = Object.fromEntries([['ops:mcp:first', first.id], ['ops:mcp:second', second.id]].filter(([id]) => (options.services ?? selection).includes(id!)));
        const instance = p.instances.create(owner, { name: 'default', agentId: options.agentId ?? agent.id, connectionId: model.id,
          resourceBindings: { [resource.id]: bindings } });
        return { first, second, run: p.runs.create(owner, { instanceId: instance.id, input: 'check' }) };
      },
    };
  } catch (error) { await close(); throw error; }
}

test('one native Plugin activates multiple HTTP/SSE services using each caller/service credential and preserves safe Run snapshots', async () => {
  const f = await fixture();
  try {
    const guest = await f.p.identity.createUser('guest', 'plugin-mcp-test-password');
    const users = [f.author, guest];
    const runs = users.map((user, i) => ({ owner: user.id, ...f.run(user.id, i ? 'guest' : 'author') }));
    for (const { owner, run, first, second } of runs) {
      const done = await f.p.runs.wait(owner, run.id, 5000);
      assert.equal(done.status, 'succeeded', JSON.stringify(done.error));
      assert.equal(done.text, 'both checked');
      assert.deepEqual(done.resources![0]!.bindings, { 'ops:mcp:first': { id: first.id, revision: 1 }, 'ops:mcp:second': { id: second.id, revision: 1 } });
      assert.ok(!JSON.stringify({ done, events: f.p.runs.events(owner, run.id) }).includes('private-key'));
    }
    assert.deepEqual(f.calls.map(call => `${call.service}:${call.key}`).sort(), [
      'first:author-first-private-key', 'second:author-second-private-key', 'first:guest-first-private-key', 'second:guest-second-private-key',
    ].sort());
    assert.ok(f.models.every(body => body.tools.length === 2));
    assert.ok(!(await readdir(f.root, { recursive: true })).some(path => path.includes('.ganyx-plugins-')));
  } finally { await f.close(); }
});

for (const mode of ['wrongOrigin', 'missingHeader'] as const) test(`Plugin ${mode} rejects before any MCP or model I/O instead of borrowing credentials`, async () => {
  const f = await fixture();
  try {
    const { run } = f.run(f.author.id, 'author', { [mode]: true });
    assert.equal((await f.p.runs.wait(f.author.id, run.id, 5000)).status, 'failed');
    assert.equal(f.calls.length, 0); assert.equal(f.models.length, 0);
  } finally { await f.close(); }
});

test('Agent narrowing activates only its selected native MCP service without mutating the shared Plugin', async () => {
  const f = await fixture();
  try {
    const agent = f.p.agents.create(f.author.id, { name: 'first-only', description: '', definition: { instructions: 'Check first.', inputSchema: { type: 'string' }, capabilities: ['tools'],
      resources: [{ id: f.resource.id, revision: 1, selection: ['ops:mcp:first'] }] } });
    f.p.agents.publish(f.author.id, agent.id, 'private');
    const { run } = f.run(f.author.id, 'author', { agentId: agent.id, services: ['ops:mcp:first'] });
    assert.equal((await f.p.runs.wait(f.author.id, run.id, 5000)).status, 'succeeded');
    assert.deepEqual(f.activated, ['first']);
    assert.deepEqual(f.models[0]!.tools.map(tool => tool.function.name), ['first_status']);
    assert.deepEqual((f.p.resources.revision(f.author.id, f.resource.id, 1).spec as { selection: string[] }).selection, selection);
  } finally { await f.close(); }
});

test('standard and standalone MCP resources compose without a generated Plugin namespace collision', async () => {
  const f = await fixture();
  try {
    assert.ok(f.resource.spec.kind === 'plugin');
    const spec = f.resource.spec;
    const imported = await f.p.resources.create(f.author.id, { name: 'collision', spec: { ...spec, name: 'ganyx-0',
      files: { ...spec.files, '.claude-plugin/plugin.json': JSON.stringify({ name: 'ganyx-0' }) },
      selection: selection.map(id => id.replace('ops:', 'ganyx-0:')),
      mcp: Object.fromEntries(Object.entries(mcp).map(([id, options]) => [id.replace('ops:', 'ganyx-0:'), options])),
    } });
    const standalone = await f.p.resources.create(f.author.id, { name: 'standalone', spec: { kind: 'mcp', name: 'extra', baseURL: f.origin + '/first',
      tools: [{ wireName: 'status', name: 'standalone_status' }], credentialRequired: true } });
    for (const resource of [imported, standalone]) await f.p.resources.publish(f.author.id, resource.id, 'private');
    const agent = f.p.agents.create(f.author.id, { name: 'combined', description: '', definition: { instructions: 'Check all.', inputSchema: { type: 'string' }, capabilities: ['tools'],
      resources: [imported, standalone].map(resource => ({ id: resource.id, revision: 1 })) } });
    f.p.agents.publish(f.author.id, agent.id, 'private');
    const model = f.p.connections.create(f.author.id, { name: 'model', protocol: 'openai-chat', model: 'fixture', baseURL: f.origin + '/v1', apiKey: 'synthetic-model-key', capabilities: ['tools'] });
    const connection = f.p.toolConnections.create(f.author.id, { name: 'caller', origin: f.origin, headers: { authorization: 'caller-private-key' } });
    const instance = f.p.instances.create(f.author.id, { name: 'default', agentId: agent.id, connectionId: model.id, resourceBindings: {
      [imported.id]: { 'ganyx-0:mcp:first': connection.id, 'ganyx-0:mcp:second': connection.id }, [standalone.id]: connection.id,
    } });
    const run = f.p.runs.create(f.author.id, { instanceId: instance.id, input: 'check' });
    assert.equal((await f.p.runs.wait(f.author.id, run.id, 5000)).status, 'succeeded');
    assert.deepEqual(f.models[0]!.tools.map(tool => tool.function.name).sort(), ['first_status', 'second_status', 'standalone_status']);
    assert.equal(f.calls.length, 3);
  } finally { await f.close(); }
});

test('publication preserves pinned MCP Runs while rotating one nested binding cancels only its caller, without retrying a tool', async () => {
  const f = await fixture(250);
  try {
    const guest = await f.p.identity.createUser('guest', 'plugin-mcp-test-password');
    const author = f.run(f.author.id, 'author'), other = f.run(guest.id, 'guest');
    for (let i = 0; f.calls.length < 2 && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(f.calls.length, 2);
    assert.ok(f.resource.spec.kind === 'plugin');
    await f.p.resources.update(f.author.id, f.resource.id, { spec: { ...f.resource.spec, files: { ...f.resource.spec.files,
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'ops', version: '2.0.0' }),
    } } });
    assert.equal((await f.p.resources.publish(f.author.id, f.resource.id, 'public')).revision, 2);
    f.p.toolConnections.update(guest.id, other.second.id, { headers: { authorization: 'rotated-private-key' } });
    assert.equal((await f.p.runs.wait(guest.id, other.run.id, 5000)).status, 'cancelled');
    assert.equal((await f.p.runs.wait(f.author.id, author.run.id, 5000)).status, 'succeeded');
    assert.equal(f.p.runs.get(f.author.id, author.run.id).resources![0]!.revision, 1);
    assert.equal(f.calls.filter(call => call.key.startsWith('guest')).length, 1);
  } finally { await f.close(); }
});
