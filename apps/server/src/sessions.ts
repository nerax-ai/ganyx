import { retainDeletedKeys } from './deleted-run-keys';
import type Database from 'better-sqlite3';
import type { Session, SessionActivity, activityQuerySchema } from '@ganyx/contracts';
import type { z } from 'zod';
import { ApiError, notFound } from './errors';
import { pageWindow, pageResult, type PageQuery } from './pagination';
import { assertHistory, historyScope, type HistoryGrant } from './applications';

type Row = {
  id: string;
  instance_id: string;
  created_at: number;
  interrupted: number;
  agent_id: string;
  application_id: string | null;
  external_user_id: string | null;
  external_session_id: string | null;
  archived: number | null;
};
const columns =
  's.id,s.instance_id,s.created_at,s.interrupted,i.agent_id,x.application_id,x.external_user_id,x.external_session_id,x.archived';
const tables = 'sessions s JOIN instances i ON i.id=s.instance_id LEFT JOIN application_sessions x ON x.session_id=s.id';
function dto(row: Row): Session {
  return {
    id: row.id,
    instanceId: row.instance_id,
    createdAt: row.created_at,
    interrupted: !!row.interrupted,
    ...(row.application_id
      ? {
          applicationId: row.application_id,
          archived: !!row.archived,
          externalUserId: row.external_user_id ?? undefined,
          externalSessionId: row.external_session_id ?? undefined,
        }
      : {}),
  };
}

export class SessionService {
  constructor(readonly db: Database.Database) {}
  get(owner: string, id: string, grant?: HistoryGrant, user?: string) {
    const row = this.db
      .prepare<[string, string], Row>(`SELECT ${columns} FROM ${tables} WHERE s.owner_id=? AND s.id=?`)
      .get(owner, id);
    if (!row) throw notFound();
    const session = dto(row);
    assertHistory(grant, { ...session, agentId: row.agent_id }, user);
    return session;
  }
  page(owner: string, query: PageQuery & { instanceId?: string } = {}, grant?: HistoryGrant, user?: string) {
    const { limit, time, id } = pageWindow(query),
      scope = historyScope(grant, user);
    const rows = this.db
      .prepare<(string | number | null)[], Row>(
        `SELECT ${columns} FROM ${tables}
      WHERE s.owner_id=? AND (s.created_at,s.id)<(?,?) AND (?='' OR s.instance_id=?) AND ${scope.sql}
      ORDER BY s.created_at DESC,s.id DESC LIMIT ?`,
      )
      .all(owner, time, id, query.instanceId ?? '', query.instanceId ?? '', ...scope.params, limit + 1);
    return pageResult(rows.map(dto), limit, (s) => [s.createdAt, s.id]);
  }
  archive(owner: string, id: string, archived: boolean) {
    return this.db
      .transaction(() => {
        if (!this.get(owner, id).applicationId) throw notFound();
        if (this.db.prepare("SELECT 1 FROM runs WHERE session_id=? AND status IN ('queued','running')").get(id))
          throw new ApiError('session_busy', 409, 'Cannot archive while running; resolve pending items or stop the run first');
        this.db.prepare('UPDATE application_sessions SET archived=? WHERE session_id=?').run(Number(archived), id);
        return this.get(owner, id);
      })
      .immediate();
  }
  activity(owner: string, query: z.output<typeof activityQuerySchema>) {
    const { limit, time, id } = pageWindow(query);
    const filters = ['s.owner_id=@owner', 'coalesce(x.archived,0)=@archived'];
    if (query.applicationId) filters.push('x.application_id=@app');
    if (query.instanceId) filters.push('s.instance_id=@instance');
    if (query.agentId) filters.push('i.agent_id=@agent');
    if (query.q) filters.push('(s.id=@q OR x.external_user_id=@q OR x.external_session_id=@q)');
    const personal = !query.applicationId && query.view !== 'application';
    if (personal)
      filters.push(`s.id IN (
        SELECT session_id FROM runs WHERE owner_id=@owner AND token_id IS NULL
        UNION SELECT session_id FROM runs WHERE owner_id=@owner AND status IN ('queued','running')
      )`);
    else filters.push('x.application_id IS NOT NULL');
    const state = {
      pending: 'pending IS NOT NULL',
      running: "pending IS NULL AND status IN ('running','queued')",
      failed: "status IN ('failed','interrupted')",
      completed: "status IN ('succeeded','cancelled')",
    };
    // Rank before pagination; only fetch the bounded page's input previews. No event scans.
    const rows = this.db
      .prepare<
        Record<string, string | number>,
        Row & {
          runId: string;
          instanceName: string;
          applicationName: string | null;
          title: string;
          status: SessionActivity['status'];
          pending: SessionActivity['pending'] | null;
          expiresAt: number | null;
          score: number;
          updatedAt: number;
        }
      >(
        `WITH latest AS (
      SELECT ${columns},i.name instanceName,a.name applicationName,r.id runId,r.status,r.token_id,
        r.created_at updatedAt,CASE WHEN r.status='running' THEN json_extract(r.snapshot,'$.interaction.expiresAt') END expiresAt,
        CASE WHEN r.status='running' AND json_extract(r.snapshot,'$.interaction.expiresAt')>@now
          THEN json_extract(r.snapshot,'$.interaction.kind') END pending
      FROM ${tables} LEFT JOIN applications a ON a.id=x.application_id
      JOIN runs r ON r.id=(SELECT h.id FROM runs h WHERE h.session_id=s.id ORDER BY h.created_at DESC,h.rowid DESC LIMIT 1)
      WHERE ${filters.join(' AND ')}
    ), ranked AS (
      SELECT *, updatedAt + CASE WHEN pending IS NOT NULL THEN 200000000000000
        WHEN status IN ('queued','running') THEN 100000000000000 ELSE 0 END AS score
      FROM latest WHERE ${personal ? '(token_id IS NULL OR pending IS NOT NULL)' : '1'} AND ${query.state ? state[query.state] : '1'}
    ), chosen AS MATERIALIZED (
      SELECT * FROM ranked WHERE (score,id)<(@time,@id) ORDER BY score DESC,id DESC LIMIT @limit
    )
    SELECT chosen.*,substr(coalesce(json_extract(r.snapshot,'$.input.prompt'),
      CASE WHEN json_type(r.snapshot,'$.input')='text' THEN json_extract(r.snapshot,'$.input') END,''),1,80) title
      FROM chosen JOIN runs r ON r.id=chosen.runId ORDER BY score DESC,chosen.id DESC`,
      )
      .all({
        owner,
        archived: Number(query.archived === 'true'),
        app: query.applicationId ?? '',
        instance: query.instanceId ?? '',
        agent: query.agentId ?? '',
        q: query.q ?? '',
        now: Date.now(),
        time,
        id,
        limit: limit + 1,
      });
    const page = pageResult(rows, limit, (row) => [row.score, row.id]);
    return {
      ...page,
      items: page.items.map((row): SessionActivity => ({
        ...dto(row),
        agentId: row.agent_id,
        instanceName: row.instanceName,
        applicationName: row.applicationName ?? undefined,
        runId: row.runId,
        status: row.status,
        updatedAt: row.updatedAt,
        title: String(row.title).trim() || row.external_session_id || row.instanceName,
        pending: row.pending ?? undefined,
        expiresAt: row.pending ? (row.expiresAt ?? undefined) : undefined,
      })),
    };
  }
  delete(owner: string, id: string) {
    this.db
      .transaction(() => {
        this.get(owner, id);
        if (this.db.prepare("SELECT id FROM runs WHERE session_id = ? AND status IN ('queued', 'running')").get(id))
          throw new ApiError('session_busy', 409, 'Cancel this session’s run before deleting its history');
        retainDeletedKeys(this.db, owner, id);
        this.db.prepare('DELETE FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE session_id = ?)').run(id);
        this.db.prepare('DELETE FROM runs WHERE session_id = ?').run(id);
        this.db.prepare('DELETE FROM sessions WHERE id = ? AND owner_id = ?').run(id, owner);
      })
      .immediate();
  }
}
