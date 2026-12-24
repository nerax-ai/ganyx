import { application } from './applications';
import { userDto, userQuery } from './identity';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { apiTokenSchema, createApiTokenSchema, type ApiToken, type User } from '@ganyx/contracts';
import type { z } from 'zod';
import type { AgentService } from './agents';
import { ApiError, notFound } from './errors';
import { pageWindow, pageResult, type PageQuery } from './pagination';

const select = 'SELECT t.*, x.application_id FROM api_tokens t LEFT JOIN application_tokens x ON x.token_id=t.id';
type Row = { application_id: string | null; id: string; owner_id: string; name: string; agent_ids: string; scopes: string; created_at: number; expires_at: number; revoked: number };
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

/** Application tokens are user-owned, limited to explicit Agents and never grant management access. */
export class TokenService {
  constructor(readonly db: Database.Database, readonly agents: AgentService, readonly onRevoked: (owner: string, id: string) => void) {}
  #dto(row: Row): ApiToken {
    return apiTokenSchema.parse({ ...(row.application_id ? { applicationId:row.application_id } : {}), id: row.id, name: row.name, agentIds: JSON.parse(row.agent_ids), scopes: JSON.parse(row.scopes), createdAt: row.created_at, expiresAt: row.expires_at, revoked: !!row.revoked });
  }
  create(owner: string, raw: z.input<typeof createApiTokenSchema>) {
    const input = createApiTokenSchema.parse(raw);
    if (input.applicationId) {
      const app = application(this.db,owner,input.applicationId);
      if (!this.db.prepare('SELECT 1 FROM applications WHERE id=? AND enabled=1').get(input.applicationId)) throw new ApiError('application_disabled',409,'Application is disabled');
      const allowed = this.db.prepare<[string,string],{agent_id:string}>('SELECT agent_id FROM instances WHERE owner_id=? AND id IN (SELECT value FROM json_each(?)) AND archived=0')
        .all(owner,JSON.stringify(app.instanceIds));
      if (input.agentIds.some(id=>!allowed.some(item=>item.agent_id===id))) throw notFound();
    }
    for (const id of input.agentIds) this.agents.require(owner, id, 'use');
    if (this.db.prepare<[string], { count: number }>('SELECT count(*) AS count FROM api_tokens WHERE owner_id = ? AND revoked = 0 AND expires_at > unixepoch() * 1000').get(owner)!.count >= 50) throw new ApiError('token_limit', 409, 'Active application token limit reached');
    const id = randomUUID(), token = `gax_${randomBytes(32).toString('base64url')}`, now = Date.now();
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO api_tokens (id, owner_id, token_hash, name, agent_ids, scopes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, owner, digest(token), input.name, JSON.stringify([...new Set(input.agentIds)]), JSON.stringify([...new Set(input.scopes)]), now, now + input.expiresInDays * 86_400_000);
      if (input.applicationId) this.db.prepare('INSERT INTO application_tokens(token_id,application_id) VALUES(?,?)').run(id,input.applicationId);
    }).immediate();
    return { token, item: this.#dto(this.db.prepare<[string], Row>(select+' WHERE t.id = ?').get(id)!) };
  }
  page(owner: string, query: PageQuery & { applicationId?:string } = {}) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db.prepare<[string, number, string, string, string, number], Row>(select+" WHERE owner_id=? AND (created_at,id)<(?,?) AND (?='' OR x.application_id=?) ORDER BY created_at DESC,id DESC LIMIT ?")
      .all(owner,time,id,query.applicationId ?? '',query.applicationId ?? '',limit+1);
    return pageResult(rows.map(row => this.#dto(row)), limit, token => [token.createdAt, token.id]);
  }
  resolve(token: string) {
    if (!/^gax_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = this.db.prepare<[string, number], Row>(select+' WHERE token_hash = ? AND revoked = 0 AND expires_at > ?').get(digest(token), Date.now());
    if (!row) return null;
    if (row.application_id && !this.db.prepare('SELECT 1 FROM applications WHERE id=? AND enabled=1').get(row.application_id)) return null;
    const user = userDto(this.db.prepare<[string], User>(userQuery+' WHERE u.id=? AND u.enabled=1').get(row.owner_id));
    return user ? { user, grant: { ...this.#dto(row), instanceIds: row.application_id ? application(this.db,row.owner_id,row.application_id).instanceIds : undefined } } : null;
  }
  revoke(owner: string, id: string) {
    if (!this.db.prepare('SELECT id FROM api_tokens WHERE id = ? AND owner_id = ?').get(id, owner)) throw notFound();
    this.db.prepare('UPDATE api_tokens SET revoked = 1 WHERE id = ?').run(id);
    this.onRevoked(owner, id);
  }
}
