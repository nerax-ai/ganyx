import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { IdentityStore } from './identity';

const stores: IdentityStore[] = [];
const dirs: string[] = [];
const open = (path = ':memory:') => {
  const store = new IdentityStore(path);
  stores.push(store);
  return store;
};
afterEach(() => {
  stores.splice(0).forEach((store) => store.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

test('users and private spaces persist without storing plaintext passwords', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ganyx-identity-'));
  dirs.push(dir);
  const path = join(dir, 'test.sqlite');
  const store = open(path);
  const alice = await store.createUser('Alice', 'test-password-alice-123');
  const bob = await store.createUser('Bob', 'test-password-bob-456');
  assert.notEqual(alice.id, bob.id);
  assert.notEqual(alice.spaceId, bob.spaceId);
  assert.equal(store.ownsSpace(alice.id, alice.spaceId), true);
  assert.equal(store.ownsSpace(bob.id, alice.spaceId), false);
  store.close();
  const reopened = open(path);
  assert.deepEqual(await reopened.authenticate('alice', 'test-password-alice-123'), alice);
  assert.equal(await reopened.authenticate('alice', 'wrong'), null);
  assert.equal(await reopened.authenticate('nobody', 'wrong'), null);
  assert.equal(readFileSync(path).includes(Buffer.from('test-password-alice-123')), false);
});

test('canonical usernames are unique and unsafe credentials are rejected', async () => {
  const store = open();
  await store.createUser('Alice', 'test-password-alice-123');
  await assert.rejects(store.createUser(' ALICE ', 'test-password-other-123'), /username_taken/);
  await assert.rejects(store.createUser('', 'test-password-other-123'), /invalid_username/);
  await assert.rejects(store.createUser('bad/name', 'test-password-other-123'), /invalid_username/);
  await assert.rejects(store.createUser('bob', 'short'), /invalid_password/);
});

test('opaque sessions are isolated, expire and can be revoked', async () => {
  const store = open();
  const alice = await store.createUser('alice', 'test-password-alice-123');
  const bob = await store.createUser('bob', 'test-password-bob-123');
  const now = Date.now();
  const a = store.createSession(alice.id, { now, ttlMs: 60_000 });
  const b = store.createSession(bob.id, { now, ttlMs: 60_000 });
  assert.notEqual(a.token, b.token);
  assert.deepEqual(store.resolveSession(a.token, now), alice);
  assert.deepEqual(store.resolveSession(b.token, now), bob);
  assert.equal(store.resolveSession(a.token, now + 60_000), null);
  store.revokeSession(a.token);
  assert.equal(store.resolveSession(a.token, now), null);
  assert.deepEqual(store.resolveSession(b.token, now), bob);
  assert.throws(() => store.createSession('unknown'));
  assert.throws(() => store.createSession(alice.id, { ttlMs: -1 }));
});

test('raw session tokens never enter persisted session rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ganyx-session-'));
  dirs.push(dir);
  const path = join(dir, 'test.sqlite');
  const store = open(path);
  const alice = await store.createUser('alice', 'test-password-alice-123');
  const session = store.createSession(alice.id);
  store.close();
  assert.equal(readFileSync(path).includes(Buffer.from(session.token)), false);
  assert.deepEqual(open(path).resolveSession(session.token), alice);
});

test('existing Bun Argon2id PHC hashes remain usable without rewriting the database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ganyx-legacy-'));
  dirs.push(dir);
  const path = join(dir, 'test.sqlite');
  const store = open(path);
  const alice = await store.createUser('alice', 'test-password-alice-123');
  store.close();
  const db = new Database(path);
  // Public fixture produced by the old password library; not a real user credential.
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(
    '$argon2id$v=19$m=65536,t=2,p=1$f56JjdipNdzW2O7yWgZCGKxi/NZKVPieS3VtX9GneDs$1VEgYb+QtBhf8K0VtnY5himX9wUXm1OPIAQJd9S9Nw4',
    alice.id,
  );
  db.close();
  const reopened = open(path);
  assert.deepEqual(await reopened.authenticate('alice', 'legacy-test-password-123'), alice);
  assert.equal(await reopened.authenticate('alice', 'wrong'), null);
});

test('unsupported database versions are refused without resetting the database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ganyx-version-'));
  dirs.push(dir);
  const path = join(dir, 'test.sqlite');
  const db = new Database(path);
  db.exec('PRAGMA user_version = 99; CREATE TABLE preserved(value TEXT);');
  db.close();
  assert.throws(() => open(path), /unsupported_database_version/);
  const unchanged = new Database(path);
  assert.equal(unchanged.pragma('user_version', { simple: true }), 99);
  assert.ok(unchanged.prepare("SELECT name FROM sqlite_master WHERE name = 'preserved'").get());
  unchanged.close();
});
