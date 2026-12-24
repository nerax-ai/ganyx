import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { ApiError } from './errors';

const retention = 24 * 60 * 60 * 1000;
const digest = (owner: string, key: string) => createHash('sha256').update(JSON.stringify([owner, key])).digest('hex');

/** Called inside the same immediate transaction as the history purge. */
export function retainDeletedKeys(db: Database.Database, owner: string, sessionId: string) {
  const now = Date.now();
  db.prepare('DELETE FROM deleted_run_keys WHERE expires_at <= ?').run(now);
  const insert = db.prepare('INSERT INTO deleted_run_keys VALUES (?, ?, ?)');
  const rows = db.prepare<[string, string], { idempotency_key: string; request_hash: string }>(
    'SELECT idempotency_key, request_hash FROM runs WHERE owner_id = ? AND session_id = ? AND idempotency_key IS NOT NULL');
  for (const row of rows.all(owner, sessionId)) insert.run(digest(owner, row.idempotency_key), row.request_hash, now + retention);
}

export function rejectDeletedKey(db: Database.Database, owner: string, key: string, hash: string) {
  const row = db.prepare<[string, number], { request_hash: string }>(
    'SELECT request_hash FROM deleted_run_keys WHERE key_hash = ? AND expires_at > ?').get(digest(owner, key), Date.now());
  if (!row) return;
  if (row.request_hash !== hash) throw new ApiError('idempotency_conflict', 409, 'This idempotency key was used for another request');
  throw new ApiError('idempotency_deleted', 409, 'This request was processed and its session was deleted');
}
