import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { agentActionSchema, agentDefinitionSchema, agentRevisionSchema, agentSchema, type Agent, type AgentAction, type AgentDefinition } from '@ganyx/contracts';
import type { z } from 'zod';
import { createAgentSchema, updateAgentSchema } from '@ganyx/contracts';
import { ApiError, notFound } from './errors';
import { validateDefinition } from './validation';
import { pageWindow, pageResult, type PageQuery } from './pagination';

type AgentRow = { id: string; owner_id: string; name: string; description: string; definition: string; visibility: 'private' | 'public'; archived: number; published_revision: number; created_at: number; updated_at: number };

export class AgentService {
  constructor(readonly db: Database.Database, readonly onAccessChanged: (id: string) => void = () => {}, readonly validateResources: (owner: string, definition: AgentDefinition) => void = () => {}) {}
  #row(id: string) { return this.db.prepare<[string], AgentRow>('SELECT * FROM agents WHERE id = ?').get(id); }
  #dto(row: AgentRow, allowedActions: AgentAction[]): Agent {
    return agentSchema.parse({ id: row.id, ownerId: row.owner_id, name: row.name, description: row.description,
      definition: JSON.parse(row.definition), visibility: row.visibility, archived: !!row.archived, allowedActions, publishedRevision: row.published_revision, createdAt: row.created_at, updatedAt: row.updated_at });
  }
  #actions(userId: string, row: AgentRow): AgentAction[] {
    let granted: readonly AgentAction[];
    if (row.owner_id === userId) granted = agentActionSchema.options;
    else {
      const grant = this.db.prepare<[string, string], { actions: string }>('SELECT actions FROM agent_grants WHERE agent_id = ? AND user_id = ?').get(row.id, userId);
      granted = [...(!row.archived && row.visibility === 'public' && row.published_revision > 0 ? ['view', 'use', 'copy'] as const : []), ...(grant ? JSON.parse(grant.actions) as AgentAction[] : [])];
    }
    return agentActionSchema.options.filter(action => granted.includes(action) && !(row.archived && ['use', 'copy'].includes(action)));
  }
  allows(userId: string, id: string, action: AgentAction): boolean {
    const row = this.#row(id);
    return !!row && this.#actions(userId, row).includes(action);
  }
  require(userId: string, id: string, action: AgentAction) {
    const row = this.#row(id), actions = row ? this.#actions(userId, row) : [];
    if (actions.includes(action)) return;
    if (actions.includes('view')) throw new ApiError('forbidden', 403, 'Permission denied for this operation');
    throw notFound();
  }
  get(userId: string, id: string): Agent {
    const row = this.#row(id);
    if (!row) throw notFound();
    return this.#visible(userId, row);
  }
  #visible(userId: string, row: AgentRow): Agent {
    const actions = this.#actions(userId, row);
    if (!actions.includes('view')) throw notFound();
    const dto = this.#dto(row, actions);
    if (actions.includes('edit')) return dto;
    if (!row.published_revision) throw notFound();
    const revision = this.#snapshot(row.id, row.published_revision);
    return { ...dto, name: revision.name, description: revision.description, definition: revision.definition };
  }
  page(userId: string, query: PageQuery & { scope?: 'mine' | 'discover'; includeArchived?: boolean } = {}, agentIds?: readonly string[]) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db.prepare<{ owner: string; scope: string; archived: number; time: number; id: string; allowed: string | null; limit: number }, AgentRow>(`SELECT a.* FROM agents a
      WHERE (a.created_at < @time OR (a.created_at = @time AND a.id < @id))
      AND ((@scope = 'mine' AND a.owner_id = @owner AND (@archived = 1 OR a.archived = 0)) OR (@scope = 'discover' AND a.archived = 0 AND a.published_revision > 0 AND
        (a.visibility = 'public' OR EXISTS (SELECT 1 FROM agent_grants g WHERE g.agent_id = a.id AND g.user_id = @owner AND EXISTS (SELECT 1 FROM json_each(g.actions) WHERE value = 'view')))))
      AND (@allowed IS NULL OR a.id IN (SELECT value FROM json_each(@allowed))) ORDER BY a.created_at DESC, a.id DESC LIMIT @limit`)
      .all({ owner: userId, scope: query.scope ?? 'mine', archived: query.includeArchived ? 1 : 0, time, id, allowed: agentIds ? JSON.stringify(agentIds) : null, limit: limit + 1 });
    return pageResult(rows.map(row => this.#visible(userId, row)), limit, agent => [agent.createdAt, agent.id]);
  }
  create(userId: string, input: z.output<typeof createAgentSchema>) {
    validateDefinition(input.definition);
    this.validateResources(userId, input.definition);
    const id = randomUUID(), now = Date.now();
    this.#unique(userId, input.name);
    this.db.prepare('INSERT INTO agents (id, owner_id, name, description, definition, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, userId, input.name, input.description, JSON.stringify(input.definition), now, now);
    return this.get(userId, id);
  }
  update(userId: string, id: string, input: z.output<typeof updateAgentSchema>) {
    const editsDraft = input.name !== undefined || input.description !== undefined || input.definition !== undefined;
    if (!editsDraft && input.archived === undefined) throw new ApiError('invalid_request', 400, 'Changes cannot be empty');
    if (editsDraft) this.require(userId, id, 'edit');
    if (input.archived !== undefined) this.require(userId, id, 'manage');
    const before = this.#row(id)!;
    if (input.definition) { validateDefinition(input.definition); this.validateResources(userId, input.definition); }
    if (input.name) this.#unique(before.owner_id, input.name, id);
    this.db.prepare('UPDATE agents SET name = ?, description = ?, definition = ?, archived = ?, updated_at = ? WHERE id = ?')
      .run(input.name ?? before.name, input.description ?? before.description, input.definition ? JSON.stringify(input.definition) : before.definition, input.archived === undefined ? before.archived : Number(input.archived), Date.now(), id);
    if (input.archived !== undefined && Number(input.archived) !== before.archived) this.onAccessChanged(id);
    return this.get(userId, id);
  }
  publish(userId: string, id: string, visibility: 'private' | 'public') {
    this.require(userId, id, 'publish');
    if (this.#row(id)!.archived) throw new ApiError('agent_archived', 409, 'Restore the Agent before publishing');
    this.validateResources(userId, agentDefinitionSchema.parse(JSON.parse(this.#row(id)!.definition)));
    const published = this.db.transaction(() => {
      const row = this.#row(id)!, revision = row.published_revision + 1, now = Date.now();
      const snapshot = { agentId: id, revision, name: row.name, description: row.description, definition: agentDefinitionSchema.parse(JSON.parse(row.definition)), createdAt: now };
      this.db.prepare('INSERT INTO agent_revisions (agent_id, revision, snapshot, created_at) VALUES (?, ?, ?, ?)').run(id, revision, JSON.stringify(snapshot), now);
      this.db.prepare('UPDATE agents SET published_revision = ?, visibility = ?, updated_at = ? WHERE id = ?').run(revision, visibility, now, id);
      return snapshot;
    }).immediate();
    this.onAccessChanged(id);
    return published;
  }
  resolveReference(userId: string, reference: string): string {
    if (this.#row(reference)) { this.require(userId, reference, 'use'); return reference; }
    const parts = reference.split('/');
    const row = parts.length === 1
      ? this.db.prepare<[string, string], { id: string }>('SELECT id FROM agents WHERE owner_id = ? AND name = ?').get(userId, reference)
      : parts.length === 2 ? this.db.prepare<[string, string], { id: string }>('SELECT a.id FROM agents a JOIN users u ON u.id = a.owner_id WHERE u.username = ? AND a.name = ?').get(parts[0]!, parts[1]!) : undefined;
    if (!row) throw notFound();
    this.require(userId, row.id, 'use');
    return row.id;
  }
  revision(userId: string, id: string, revision: number) {
    this.require(userId, id, 'view');
    return this.#snapshot(id, revision);
  }
  revisions(userId: string, id: string, query: PageQuery = {}) {
    this.require(userId, id, 'view');
    const { limit, time } = pageWindow(query);
    const rows = this.db.prepare<[string, number, number], { snapshot: string }>('SELECT snapshot FROM agent_revisions WHERE agent_id = ? AND revision < ? ORDER BY revision DESC LIMIT ?').all(id, time, limit + 1);
    return pageResult(rows.map(row => {
      const { definition: _definition, ...summary } = agentRevisionSchema.parse(JSON.parse(row.snapshot));
      return summary;
    }), limit, revision => [revision.revision, id]);
  }
  grants(userId: string, id: string, query: PageQuery = {}) {
    this.require(userId, id, 'manage');
    const page = pageWindow(query);
    const rows = this.db.prepare<[string, number, string, number], { userId: string; username: string; actions: string }>(`SELECT g.user_id AS userId, u.username, g.actions FROM agent_grants g JOIN users u ON u.id = g.user_id
      WHERE g.agent_id = ? AND (? > 0 OR g.user_id < ?) ORDER BY g.user_id DESC LIMIT ?`).all(id, page.time, page.id, page.limit + 1);
    return pageResult(rows.map(row => ({ ...row, actions: JSON.parse(row.actions) as AgentAction[] })), page.limit, grant => [0, grant.userId]);
  }
  effectiveRevision(userId: string, id: string, revision?: number) {
    this.require(userId, id, 'use');
    const row = this.#row(id)!;
    if (!row.published_revision) throw new ApiError('not_published', 409, 'Publish the Agent first');
    return this.#snapshot(id, revision ?? row.published_revision);
  }
  #snapshot(id: string, revision: number) {
    const row = this.db.prepare<[string, number], { snapshot: string }>('SELECT snapshot FROM agent_revisions WHERE agent_id = ? AND revision = ?').get(id, revision);
    if (!row) throw notFound();
    return agentRevisionSchema.parse(JSON.parse(row.snapshot));
  }
  copy(userId: string, id: string, name: string) {
    this.require(userId, id, 'copy');
    const row = this.#row(id)!;
    if (!row.published_revision) throw new ApiError('not_published', 409, 'Publish the Agent first');
    const source = this.revision(userId, id, row.published_revision);
    return this.create(userId, { name, description: source.description, definition: source.definition });
  }
  grant(userId: string, id: string, targetUserId: string, actions: AgentAction[]) {
    this.require(userId, id, 'manage');
    if (actions.some(action => ['copy', 'edit', 'publish', 'manage'].includes(action)) && !actions.includes('view')) throw new ApiError('invalid_grant', 400, 'Definition actions require view permission; use may be granted separately');
    if (!this.db.prepare('SELECT id FROM users WHERE id = ?').get(targetUserId)) throw notFound();
    if (actions.length) this.db.prepare('INSERT INTO agent_grants VALUES (?, ?, ?) ON CONFLICT(agent_id, user_id) DO UPDATE SET actions = excluded.actions')
      .run(id, targetUserId, JSON.stringify([...new Set(actions)]));
    else this.db.prepare('DELETE FROM agent_grants WHERE agent_id = ? AND user_id = ?').run(id, targetUserId);
    this.onAccessChanged(id);
  }
  #unique(owner: string, name: string, except = '') {
    if (this.db.prepare('SELECT id FROM agents WHERE owner_id = ? AND name = ? AND id <> ?').get(owner, name, except)) throw new ApiError('name_taken', 409, 'Agent name already exists');
  }
}
