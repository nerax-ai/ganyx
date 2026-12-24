import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { applicationSchema, type ApiToken, type Application } from '@ganyx/contracts';
import { ApiError, notFound } from './errors';
import { pageWindow, pageResult, type PageQuery } from './pagination';
import type { InstanceService } from './instances';
import type { TokenService } from './tokens';

type Row = { id: string; name: string; description: string; created_at: number; enabled:number; instance_ids: string };
function dto(row: Row): Application {
  return applicationSchema.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    createdAt: row.created_at,
    enabled:!!row.enabled,
    instanceIds: JSON.parse(row.instance_ids),
  });
}

export function application(db: Database.Database, owner: string, id: string) {
  const row = db.prepare<[string, string], Row>('SELECT * FROM applications WHERE owner_id=? AND id=?').get(owner, id);
  if (!row) throw notFound();
  return dto(row);
}

export class ApplicationService {
  constructor(
    readonly db: Database.Database,
    readonly instances: InstanceService,
    readonly tokens: TokenService,
  ) {}
  page(owner: string, query: PageQuery) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db
      .prepare<[string, number, string, number], Row>(
        'SELECT * FROM applications WHERE owner_id=? AND (created_at,id)<(?,?) ORDER BY created_at DESC,id DESC LIMIT ?',
      )
      .all(owner, time, id, limit + 1);
    return pageResult(rows.map(dto), limit, (item) => [item.createdAt, item.id]);
  }
  save(owner: string, input: { name: string; description?: string; instanceIds: string[] }, existing?: string) {
    const id = existing ?? randomUUID(),
      ids = [...new Set(input.instanceIds)];
    const revoked = this.db
      .transaction(() => {
        const prior = existing ? application(this.db, owner, id) : undefined;
        for (const instance of ids) {
          const item = this.instances.get(owner, instance);
          if (item.archived) throw new ApiError('instance_archived', 409, 'Cannot bind an archived instance');
          this.instances.agents.require(owner, item.agentId, 'use');
        }
        if (this.db.prepare('SELECT 1 FROM applications WHERE owner_id=? AND name=? AND id<>?').get(owner, input.name, id))
          throw new ApiError('name_taken', 409, 'Application name already exists');
        if (!prior) {
          this.db
            .prepare('INSERT INTO applications(id,owner_id,name,description,instance_ids,created_at) VALUES(?,?,?,?,?,?)')
            .run(id, owner, input.name, input.description ?? '', JSON.stringify(ids), Date.now());
          return [];
        }
        this.db
          .prepare('UPDATE applications SET name=?,description=?,instance_ids=? WHERE id=? AND owner_id=?')
          .run(input.name, input.description ?? prior.description, JSON.stringify(ids), id, owner);
        // A binding change must never silently expand an existing credential.
        if (ids.length === prior.instanceIds.length && ids.every((value) => prior.instanceIds.includes(value))) return [];
        return this.db
          .prepare<[string, string], { id: string }>(
            `UPDATE api_tokens SET revoked=1 WHERE owner_id=? AND revoked=0
        AND id IN (SELECT token_id FROM application_tokens WHERE application_id=?) RETURNING id`,
          )
          .all(owner, id);
      })
      .immediate();
    for (const item of revoked) this.tokens.onRevoked(owner, item.id);
    return application(this.db, owner, id);
  }
}

// One predicate for both collection routes. Personal login can administer all owned
// records. An unbound legacy token can never read a named application's records.
export type HistoryGrant = ApiToken & { instanceIds?: string[] };
export function historyScope(grant?: HistoryGrant, externalUserId?: string) {
  if (!grant) return { sql: '1', params: [] as (string | null)[] };
  return {
    sql: `i.agent_id IN (SELECT value FROM json_each(?)) AND x.application_id IS ? AND x.external_user_id IS ?
          AND (x.application_id IS NULL OR i.id IN (SELECT value FROM json_each(?)))`,
    params: [
      JSON.stringify(grant.agentIds),
      grant.applicationId ?? null,
      grant.applicationId ? (externalUserId ?? null) : null,
      JSON.stringify(grant.instanceIds ?? []),
    ],
  };
}

export function assertHistory(
  grant: HistoryGrant | undefined,
  record: { instanceId: string; agentId: string; applicationId?: string; externalUserId?: string },
  user?: string,
) {
  if (
    grant &&
    (!grant.agentIds.includes(record.agentId) ||
      grant.applicationId !== record.applicationId ||
      (grant.applicationId && (!grant.instanceIds?.includes(record.instanceId) || record.externalUserId !== user)))
  )
    throw notFound();
}
