import type Database from 'better-sqlite3';
import { ApiError, notFound } from './errors';
import type { IdentityStore } from './identity';
import { pageResult, pageWindow, type PageQuery } from './pagination';

type Account = { id: string; username: string; role: 'admin' | 'user'; enabled: number; createdAt: number };
const accounts = 'SELECT id,username,role,enabled,created_at AS createdAt FROM users';
const account = (row: Account) => ({ ...row, enabled: !!row.enabled });
type InventoryKind = 'agent' | 'resource' | 'application';

export class Administration {
  constructor(
    readonly db: Database.Database,
    readonly identity: IdentityStore,
    readonly registrationDefault: boolean,
    readonly onDisabled: (userId: string) => void,
    readonly onInventoryChanged: (kind: InventoryKind, id: string, ownerId: string, disabled: boolean) => void,
  ) {}
  assert(actor: string) {
    if (!this.db.prepare("SELECT 1 FROM users WHERE id=? AND role='admin' AND enabled=1").get(actor))
      throw new ApiError('admin_required', 403, 'Platform administrator permission required');
  }
  audit(actor: string, action: string, subject: string) {
    this.db
      .prepare('INSERT INTO administration_audit(actor_id,action,subject,created_at) VALUES(?,?,?,?)')
      .run(actor, action, subject, Date.now());
  }
  users(query: PageQuery) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db
      .prepare<
        [number, string, number],
        Account
      >(accounts + ' WHERE (created_at,id)<(?,?) ORDER BY created_at DESC,id DESC LIMIT ?')
      .all(time, id, limit + 1);
    return pageResult(rows.map(account), limit, (u) => [u.createdAt, u.id]);
  }
  async addUser(actor: string, input: { username: string; password: string }) {
    try {
      const user = await this.identity.createUser(input.username, input.password, (id) => {
        this.assert(actor);
        this.audit(actor, 'user.create', id);
      });
      return account(this.db.prepare<[string], Account>(accounts + ' WHERE id=?').get(user.id)!);
    } catch (error) {
      if (error instanceof Error && error.message === 'username_taken')
        throw new ApiError('username_taken', 409, 'Username unavailable');
      throw error;
    }
  }
  changeUser(actor: string, id: string, patch: { role?: 'user' | 'admin'; enabled?: boolean }) {
    const value = this.db
      .transaction(() => {
        this.assert(actor);
        const old = this.db.prepare<[string], Account>(accounts + ' WHERE id=?').get(id);
        if (!old) throw notFound();
        const role = patch.role ?? old.role,
          enabled = patch.enabled ?? !!old.enabled;
        if (
          old.enabled &&
          old.role === 'admin' &&
          (!enabled || role !== 'admin') &&
          !this.db.prepare("SELECT 1 FROM users WHERE id<>? AND role='admin' AND enabled=1 LIMIT 1").get(id)
        )
          throw new ApiError('last_admin', 409, 'At least one enabled administrator must remain');
        this.db.prepare('UPDATE users SET role=?,enabled=? WHERE id=?').run(role, Number(enabled), id);
        if (!enabled || old.role !== role) this.db.prepare('DELETE FROM auth_sessions WHERE user_id=?').run(id);
        if (!enabled) {
          this.db.prepare('UPDATE api_tokens SET revoked=1 WHERE owner_id=?').run(id);
        }
        this.audit(actor, 'user.' + (enabled ? 'enable' : 'disable') + '.' + role, id);
        return { ...account(old), role, enabled };
      })
      .immediate();
    if (!value.enabled) this.onDisabled(id);
    return value;
  }
  settings() {
    const rows = this.db
      .prepare<
        [],
        { key: string; value: string }
      >("SELECT key,value FROM platform_metadata WHERE key IN ('registration-enabled','platform-title','default-model')")
      .all();
    const values = new Map(rows.map((row) => [row.key, row.value]));
    return {
      registrationEnabled: values.has('registration-enabled')
        ? values.get('registration-enabled') === '1'
        : this.registrationDefault,
      title: values.get('platform-title') ?? 'Ganyx',
      defaultModel: values.get('default-model') ?? null,
    };
  }
  saveSettings(actor: string, patch: { registrationEnabled?: boolean; title?: string; defaultModel?: string | null }) {
    this.db
      .transaction(() => {
        this.assert(actor);
        const set = this.db.prepare(
          'INSERT INTO platform_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        );
        if (patch.registrationEnabled !== undefined)
          set.run('registration-enabled', patch.registrationEnabled ? '1' : '0');
        if (patch.title !== undefined) set.run('platform-title', patch.title);
        if (patch.defaultModel === null)
          this.db.prepare("DELETE FROM platform_metadata WHERE key='default-model'").run();
        else if (patch.defaultModel !== undefined) set.run('default-model', patch.defaultModel);
        this.audit(actor, 'platform.settings', 'platform');
      })
      .immediate();
    return this.settings();
  }
  audits(query: PageQuery) {
    const { limit, time, id } = pageWindow(query);
    if (id && !/^\d{1,16}$/.test(id)) throw new ApiError('invalid_cursor', 400, 'Invalid pagination cursor');
    const index = id === '' ? Number.MAX_SAFE_INTEGER : Number(id);
    const rows = this.db
      .prepare<
        [number, number, number],
        { createdAt: number; id: number; actorId: string; action: string; subject: string }
      >('SELECT id,actor_id AS actorId,action,subject,created_at AS createdAt FROM administration_audit WHERE (created_at,id)<(?,?) ORDER BY created_at DESC,id DESC LIMIT ?')
      .all(time, index, limit + 1);
    return pageResult(
      rows.map((r) => ({ ...r, id: String(r.id) })),
      limit,
      (r) => [r.createdAt, r.id],
    );
  }
  summary() {
    const count = (sql: string) => this.db.prepare<[], { n: number }>(sql).get()!.n;
    const since = Date.now() - 86400000;
    const runs = this.db
      .prepare<
        [number],
        { status: string; total: number }
      >('SELECT status,count(*) AS total FROM runs WHERE created_at>=? GROUP BY status')
      .all(since);
    return {
      users: count('SELECT count(*) AS n FROM users'),
      activeUsers: count('SELECT count(*) AS n FROM users WHERE enabled=1'),
      applications: count('SELECT count(*) AS n FROM applications WHERE enabled=1'),
      runs,
    };
  }
  #inventorySql(kind: InventoryKind) {
    switch (kind) {
      case 'agent':
        return "SELECT id, (SELECT json_extract(snapshot,'$.name') FROM agent_revisions WHERE agent_id=agents.id AND revision=agents.published_revision) AS name, owner_id AS ownerId, (NOT archived) AS enabled, created_at AS createdAt, 'agent' AS type FROM agents WHERE visibility='public' AND published_revision>0";
      case 'resource':
        return "SELECT id, (SELECT json_extract(snapshot,'$.name') FROM resource_revisions WHERE resource_id=resources.id AND revision=resources.published_revision) AS name, owner_id AS ownerId, enabled, created_at AS createdAt, (SELECT json_extract(snapshot,'$.spec.kind') FROM resource_revisions WHERE resource_id=resources.id AND revision=resources.published_revision) AS type FROM resources WHERE visibility='public' AND published_revision>0";
      case 'application':
        return "SELECT id, name, owner_id AS ownerId, enabled, created_at AS createdAt, 'application' AS type FROM applications WHERE 1";
    }
  }
  inventory(kind: InventoryKind, query: PageQuery) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db
      .prepare<
        [number, string, number],
        { id: string; name: string; ownerId: string; enabled: number; createdAt: number; type: string | null }
      >(this.#inventorySql(kind) + ' AND (created_at,id)<(?,?) ORDER BY created_at DESC,id DESC LIMIT ?')
      .all(time, id, limit + 1);
    const activity =
      kind === 'application'
        ? this.db
            .prepare<[string, number], { id: string; runs: number; failures: number }>(
              `SELECT x.application_id AS id,count(*) AS runs,sum(r.status='failed') AS failures
       FROM application_sessions x JOIN runs r ON x.session_id=r.session_id
       WHERE x.application_id IN (SELECT value FROM json_each(?)) AND r.created_at>=?
       GROUP BY x.application_id`,
            )
            .all(JSON.stringify(rows.map((r) => r.id)), Date.now() - 86_400_000)
        : [];
    return pageResult(
      rows.map((r) => {
        const stats = activity.find((item) => item.id === r.id);
        return {
          ...r,
          enabled: !!r.enabled,
          type: r.type ?? 'resource',
          ...(kind === 'application' ? { runs: stats?.runs ?? 0, failures: stats?.failures ?? 0 } : {}),
        };
      }),
      limit,
      (r) => [r.createdAt, r.id],
    );
  }
  changeInventory(actor: string, kind: InventoryKind, id: string, enabled: boolean) {
    const owner = this.db
      .transaction(() => {
        this.assert(actor);
        const row = this.db.prepare<[string], { ownerId: string }>(this.#inventorySql(kind) + ' AND id=?').get(id);
        if (!row) throw notFound();
        if (kind === 'application')
          this.db.prepare('UPDATE applications SET enabled=? WHERE id=?').run(Number(enabled), id);
        else {
          if (enabled) throw new ApiError('public_restore_owner', 409, 'The resource owner must review before restoring publication');
          // Withdraw the item, retaining immutable revision and private ownership.
          if (kind === 'agent') this.db.prepare("UPDATE agents SET visibility='private',archived=1 WHERE id=?").run(id);
          else this.db.prepare("UPDATE resources SET visibility='private',enabled=0 WHERE id=?").run(id);
        }
        if (kind === 'application' && !enabled)
          this.db
            .prepare(
              'UPDATE api_tokens SET revoked=1 WHERE id IN (SELECT token_id FROM application_tokens WHERE application_id=?)',
            )
            .run(id);
        this.audit(actor, kind + (enabled ? '.enable' : '.disable'), id);
        return row.ownerId;
      })
      .immediate();
    this.onInventoryChanged(kind, id, owner, !enabled);
  }
}
