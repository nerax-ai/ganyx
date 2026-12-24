import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPlatform } from './platform';
import { endpointURL, pinTarget } from './network';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('BYOK connections encrypt credentials, enforce ownership and retain immutable credential versions', async () => {
  const platform = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(9) });
  try {
    const alice = await platform.identity.createUser('alice', 'connection-test-password-123');
    const bob = await platform.identity.createUser('bob', 'connection-test-password-123');
    const input = { name: 'my-model', protocol: 'openai-chat' as const, baseURL: 'https://api.example.com/v1', model: 'my-model', apiKey: 'synthetic-key-alice', capabilities: ['tools' as const] };
    const connection = platform.connections.create(alice.id, input);
    assert.equal(JSON.stringify(connection).includes(input.apiKey), false);
    assert.equal(connection.credentialRevision, 1);
    assert.deepEqual(platform.connections.page(bob.id).items, []);
    assert.throws(() => platform.connections.get(bob.id, connection.id), { code: 'not_found' });
    assert.throws(() => platform.connections.resolve(bob.id, connection.id, 1), { code: 'not_found' });
    const encrypted = platform.db.prepare('SELECT envelope FROM connection_credentials WHERE connection_id = ?').get(connection.id) as { envelope: string };
    assert.equal(encrypted.envelope.includes(input.apiKey), false);
    assert.equal(platform.connections.resolve(alice.id, connection.id, 1).apiKey, input.apiKey);
    const rotated = platform.connections.update(alice.id, connection.id, { apiKey: 'synthetic-key-alice-new' });
    assert.equal(rotated.credentialRevision, 2);
    assert.throws(() => platform.connections.resolve(alice.id, connection.id, 1), { code: 'credential_revoked' });
    assert.equal(platform.connections.resolve(alice.id, connection.id, 2).apiKey, 'synthetic-key-alice-new');
    platform.connections.update(alice.id, connection.id, { enabled: false });
    assert.throws(() => platform.connections.resolve(alice.id, connection.id, 2), { code: 'connection_disabled' });
  } finally { await platform.close(); }
});

test('untrusted endpoints cannot target local networks or redirect credentials; explicit deployment policy permits an intranet origin', async () => {
  const publicDNS = async () => [{ address: '93.184.216.34', family: 4 as const }];
  const privateDNS = async () => [{ address: '10.20.30.40', family: 4 as const }];
  for (const url of ['http://example.com/v1', 'https://user:password@example.com/v1', 'https://example.com/v1?key=hidden', 'https://example.com/v1#fragment', 'https://169.254.169.254/v1', 'https://127.0.0.1/v1', 'https://[::ffff:127.0.0.1]/v1', 'https://100.100.100.200/v1']) {
    await assert.rejects(pinTarget(url, {}, publicDNS));
  }
  await assert.rejects(pinTarget('https://api.example.com/v1', {}, privateDNS), { code: 'network_denied' });
  await assert.rejects(pinTarget('https://api.example.com/v1', {}, async () => [...await publicDNS(), ...await privateDNS()]), { code: 'network_denied' });
  const allowed = await pinTarget('https://intranet.example.com/v1', { allowedPrivateOrigins: ['https://intranet.example.com'] }, privateDNS);
  try {
    assert.equal(allowed.address, '10.20.30.40');
    assert.equal(allowed.baseURL.href, 'https://intranet.example.com/v1/');
    assert.equal(allowed.url('/chat/completions').href, 'https://intranet.example.com/v1/chat/completions');
    assert.throws(() => allowed.url('https://evil.example.com/'), { code: 'network_denied' });
    assert.throws(() => allowed.url('../admin'), { code: 'network_denied' });
    for (const path of ['foo/%2e%2e/admin', 'foo/%2fadmin', 'foo/%5cadmin', 'foo/%00', '//evil.example.com/admin', 'foo/%zz'])
      assert.throws(() => allowed.url(path), { code: 'network_denied' });
    assert.equal(allowed.url('services/api%20gateway').pathname, '/v1/services/api%20gateway');
  } finally { await allowed.close(); }
  await assert.rejects(pinTarget('https://169.254.169.254/v1', { allowedPrivateOrigins: ['https://169.254.169.254'] }, privateDNS), { code: 'network_denied' });
  for (const url of ['https://[fd00:ec2::254]', 'https://[2002:7f00:1::]', 'https://168.63.129.16']) await assert.rejects(pinTarget(url, { allowedPrivateOrigins: [new URL(url).origin] }), { code: 'network_denied' });
  const cancellation = new AbortController();
  const pending = pinTarget('https://resolver.example', {}, async () => new Promise(() => {}), cancellation.signal);
  cancellation.abort();
  await assert.rejects(pending, { code: 'dns_failed' });
});

test('network failures explain the remedy without echoing endpoints or credentials', async () => {
  const check = (pattern: RegExp, code = 'network_denied') => (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as Error & { code: string }).code, code);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /synthetic-secret|internal\.example|10\.20\.30\.40/);
    return true;
  };
  assert.throws(() => endpointURL('invalid synthetic-secret'), check(/valid HTTP or HTTPS/));
  for (const url of ['https://user:synthetic-secret@internal.example', 'https://internal.example?token=synthetic-secret', 'https://internal.example#synthetic-secret'])
    assert.throws(() => endpointURL(url), check(/username, password, query parameters or fragment/));
  assert.throws(() => endpointURL('ftp://internal.example'), check(/HTTP or HTTPS only/));
  assert.throws(() => endpointURL('http://internal.example:8888'), check(/HTTP.*scheme, host and port.*GANYX_ALLOWED_PRIVATE_ORIGINS/));
  assert.throws(() => endpointURL('http://internal.example:8889', { allowedPrivateOrigins: ['http://internal.example:8888'] }), check(/HTTP.*GANYX_ALLOWED_PRIVATE_ORIGINS/));
  await assert.rejects(pinTarget('https://internal.example', {}, async () => [{ address: '10.20.30.40', family: 4 }]), check(/private address.*GANYX_ALLOWED_PRIVATE_ORIGINS/));
  await assert.rejects(pinTarget('https://169.254.169.254', { allowedPrivateOrigins: ['https://169.254.169.254'] }), check(/protected.*cannot be allowlisted/));
  await assert.rejects(pinTarget('https://internal.example', {}, async () => { throw new Error('synthetic-secret'); }), check(/server DNS.*VPN/, 'dns_failed'));
  const allowed = await pinTarget('http://internal.example:8888', { allowedPrivateOrigins: ['http://internal.example:8888'] }, async () => [{ address: '10.20.30.40', family: 4 }]);
  try { assert.equal(allowed.address, '10.20.30.40'); } finally { await allowed.close(); }
});

test('tool connections accept an operator-approved HTTP origin without widening other destinations', async () => {
  const origin = 'http://internal.example:8888';
  const platform = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(9), network: { allowedPrivateOrigins: [origin] } });
  try {
    const user = await platform.identity.createUser('author', 'network-test-password-123');
    const input = { name: 'intranet', origin, headers: { authorization: 'Bearer synthetic-network-secret' } };
    const saved = platform.toolConnections.create(user.id, input);
    assert.equal(saved.origin, origin);
    assert.ok(!JSON.stringify(saved).includes('synthetic-network-secret'));
    assert.throws(() => platform.toolConnections.create(user.id, { ...input, name: 'other', origin: 'http://other.example:8888' }), { code: 'network_denied' });
  } finally { await platform.close(); }
});

test('Agent instances belong to the caller; a shared Agent never borrows the author connection', async () => {
  const platform = createPlatform({ databasePath: ':memory:', publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(9) });
  try {
    const alice = await platform.identity.createUser('alice', 'instance-test-password-123');
    const bob = await platform.identity.createUser('bob', 'instance-test-password-123');
    const agent = platform.agents.create(alice.id, { name: 'ops', description: '', definition: { instructions: 'Inspect', capabilities: [], resources: [], inputSchema: { type: 'object' } } });
    platform.agents.publish(alice.id, agent.id, 'public');
    const connection = platform.connections.create(alice.id, { name: 'mine', protocol: 'openai-chat', baseURL: 'https://api.example.com/v1', model: 'model', apiKey: 'synthetic-key', capabilities: [] });
    assert.throws(() => platform.instances.create(bob.id, { agentId: agent.id, name: 'stolen', connectionId: connection.id }), { code: 'not_found' });
    const own = platform.connections.create(bob.id, { name: 'mine', protocol: 'openai-chat', baseURL: 'https://api.example.com/v1', model: 'model', apiKey: 'synthetic-bob-key', capabilities: [] });
    const a = platform.instances.create(bob.id, { agentId: agent.id, name: 'first', connectionId: own.id });
    const b = platform.instances.create(bob.id, { agentId: agent.id, name: 'second', connectionId: own.id });
    assert.notEqual(a.id, b.id);
    assert.equal(a.ownerId, bob.id);
    assert.deepEqual(platform.instances.page(alice.id).items, []);
    assert.throws(() => platform.instances.get(alice.id, a.id), { code: 'not_found' });
    platform.agents.publish(alice.id, agent.id, 'private');
    assert.throws(() => platform.instances.resolve(bob.id, a.id), { code: 'not_found' });
  } finally { await platform.close(); }
});

test('opening an existing platform with a different master key fails before accepting new credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-key-binding-'));
  const options = { databasePath: join(root, 'db.sqlite'), publicOrigin: 'http://localhost', masterKey: new Uint8Array(32).fill(1) };
  try {
    const initial = createPlatform(options);
    await initial.close();
    assert.throws(() => createPlatform({ ...options, masterKey: new Uint8Array(32).fill(2) }), /invalid_master_key/);
    const recovered = createPlatform(options);
    await recovered.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});
