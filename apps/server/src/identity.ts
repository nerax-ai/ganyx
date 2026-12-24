import type Database from 'better-sqlite3';
import { hash, verify, argon2id } from 'argon2';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { User } from '@ganyx/contracts';
import { openDatabase } from './database';

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const normalizeUsername = (username: string) => username.trim().toLowerCase();
export const userQuery = "SELECT u.id, u.username, s.id AS spaceId, u.role FROM users u JOIN spaces s ON s.owner_id = u.id";
export function userDto(row: User | undefined): User | null {
  if (!row) return null;
  const {role,...user}=row;
  return role==='admin'?{...user,role}:user;
}

/** Server-internal identity storage; callers never receive password hashes or raw stored tokens. */
export class IdentityStore {
  readonly #db: Database.Database;
  readonly #ownsDatabase: boolean;
  #closed = false;

  constructor(path: string | Database.Database = ':memory:') {
    this.#ownsDatabase = typeof path === 'string';
    this.#db = typeof path === 'string' ? openDatabase(path) : path;
  }

  async createUser(username: string, password: string, authorize?: (userId:string) => void): Promise<User> {
    username = normalizeUsername(username);
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(username)) throw new Error('invalid_username');
    if (password.length < 12 || password.length > 1024) throw new Error('invalid_password');
    const passwordHash = await hash(password, { type: argon2id, memoryCost: 65_536, timeCost: 2, parallelism: 1 });
    const user = { id: randomUUID(), username, spaceId: randomUUID() };
    this.#db.transaction(() => {
      if (this.#db.prepare('SELECT id FROM users WHERE username = ?').get(username)) throw new Error('username_taken');
      this.#db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(user.id, user.username, passwordHash, Date.now());
      this.#db.prepare('INSERT INTO spaces (id, owner_id) VALUES (?, ?)').run(user.spaceId, user.id);
      authorize?.(user.id);
    }).immediate();
    return user;
  }

  async authenticate(username: string, password: string): Promise<User | null> {
    if (password.length > 1024) return null;
    const row = this.#db.prepare<[string], { id: string; password_hash: string }>(
      'SELECT id, password_hash FROM users WHERE username = ? AND enabled=1',
    ).get(normalizeUsername(username));
    // An unknown account does the same expensive verification as a bad password.
    const dummy = '$argon2id$v=19$m=65536,t=2,p=1$f56JjdipNdzW2O7yWgZCGKxi/NZKVPieS3VtX9GneDs$1VEgYb+QtBhf8K0VtnY5himX9wUXm1OPIAQJd9S9Nw4';
    const valid = await verify(row?.password_hash ?? dummy, password);
    if (!row || !valid) return null;
    return userDto(this.#db.prepare<[string], User>(`${userQuery} WHERE u.id = ? AND u.enabled=1`).get(row.id));
  }

  ownsSpace(userId: string, spaceId: string): boolean {
    return this.#db.prepare('SELECT 1 FROM spaces WHERE id = ? AND owner_id = ?').get(spaceId, userId) !== undefined;
  }
  findByUsername(username: string): User | null {
    return userDto(this.#db.prepare<[string], User>(`${userQuery} WHERE u.username = ? AND u.enabled=1`).get(normalizeUsername(username)));
  }

  createSession(userId: string, options: { now?: number; ttlMs?: number } = {}) {
    const now = options.now ?? Date.now();
    const ttl = options.ttlMs ?? 8 * 60 * 60 * 1000;
    const expiresAt = now + ttl;
    if (!Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 30 * 24 * 60 * 60 * 1000) {
      throw new Error('invalid_session_lifetime');
    }
    const token = randomBytes(32).toString('base64url');
    this.#db.prepare('INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(hashToken(token), userId, expiresAt);
    return { token, expiresAt };
  }

  resolveSession(token: string, now = Date.now()): User | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return userDto(this.#db.prepare<[string, number], User>(`${userQuery}
      JOIN auth_sessions a ON a.user_id = u.id WHERE a.token_hash = ? AND a.expires_at > ? AND u.enabled=1`)
      .get(hashToken(token), now));
  }

  /** One-time, explicit operator action; ordinary registration never calls this. */
  bootstrapAdmin(userId: string) {
    this.#db.transaction(() => {
      if (this.#db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) throw Error('administrator_already_configured');
      if (!this.#db.prepare("UPDATE users SET role='admin' WHERE id=? AND enabled=1").run(userId).changes) throw Error('operator_account_not_found');
      this.#db.prepare('DELETE FROM auth_sessions WHERE user_id=?').run(userId);
      this.#db.prepare("INSERT INTO administration_audit(actor_id,action,subject,created_at) VALUES(?,'bootstrap',?,?)").run(userId,userId,Date.now());
    }).immediate();
  }

  revokeSession(token: string): void {
    this.#db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(hashToken(token));
  }

  close(): void {
    if (!this.#closed) { if (this.#ownsDatabase) this.#db.close(); this.#closed = true; }
  }
}
