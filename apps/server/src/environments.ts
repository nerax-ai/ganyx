import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createEnvironmentSchema, updateEnvironmentSchema, environmentSchema, type Environment, type ResourceBindings } from '@ganyx/contracts';
import type { ToolConnectionService } from './tool-connections';
import { ApiError, notFound } from './errors';
import { pageWindow, pageResult, type PageQuery } from './pagination';

type Row = { id: string; owner_id: string; name: string; notes: string; configuration: string; connections: string; revision: number; enabled: number; created_at: number; updated_at: number };
export class EnvironmentService {
  constructor(readonly db: Database.Database, readonly tools: ToolConnectionService, readonly onChanged: () => void) {}
  get(owner: string, id: string): Environment {
    const row = this.db.prepare<[string, string], Row>('SELECT * FROM environments WHERE owner_id = ? AND id = ?').get(owner, id);
    if (!row) throw notFound();
    return environmentSchema.parse({ id, ownerId: owner, name: row.name, notes: row.notes, configuration: JSON.parse(row.configuration), connections: JSON.parse(row.connections), revision: row.revision, enabled: !!row.enabled, createdAt: row.created_at, updatedAt: row.updated_at });
  }
  page(owner: string, query: PageQuery = {}) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db.prepare<[string, number, number, string, number], Row>('SELECT * FROM environments WHERE owner_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?').all(owner, time, time, id, limit + 1);
    return pageResult(rows.map(row => this.get(owner, row.id)), limit, row => [row.createdAt, row.id]);
  }
  #connections(owner: string, bindings: ResourceBindings) {
    for (const value of Object.values(bindings)) for (const id of typeof value === 'string' ? [value] : Object.values(value)) this.tools.get(owner, id);
  }
  #unique(owner: string, name: string, except = '') {
    if (this.db.prepare('SELECT id FROM environments WHERE owner_id = ? AND name = ? AND id <> ?').get(owner, name, except)) throw new ApiError('name_taken', 409, 'Environment name already exists');
  }
  #record(owner: string, id: string, action: string, revision: number) { this.db.prepare('INSERT INTO environment_audit (owner_id, subject_id, action, revision, created_at) VALUES (?, ?, ?, ?, ?)').run(owner, id, action, revision, Date.now()); }
  create(owner: string, raw: unknown) {
    const value = createEnvironmentSchema.parse(raw), id = randomUUID(), now = Date.now();
    this.#unique(owner, value.name); this.#connections(owner, value.connections);
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO environments (id, owner_id, name, notes, configuration, connections, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, owner, value.name, value.notes, JSON.stringify(value.configuration), JSON.stringify(value.connections), now, now);
      this.#record(owner, id, 'environment.created', 1);
    })();
    return this.get(owner, id);
  }
  update(owner: string, id: string, raw: unknown) {
    const value = { ...this.get(owner, id), ...updateEnvironmentSchema.parse(raw) };
    this.#unique(owner, value.name, id); this.#connections(owner, value.connections);
    this.db.transaction(() => {
      this.db.prepare('UPDATE environments SET name = ?, notes = ?, configuration = ?, connections = ?, revision = revision + 1, enabled = ?, updated_at = ? WHERE id = ? AND owner_id = ?').run(value.name, value.notes, JSON.stringify(value.configuration), JSON.stringify(value.connections), Number(value.enabled), Date.now(), id, owner);
      this.#record(owner, id, 'environment.updated', value.revision + 1);
    })();
    this.onChanged(); return this.get(owner, id);
  }
  remove(owner: string, id: string) {
    const env = this.get(owner, id);
    this.db.transaction(() => { this.db.prepare('DELETE FROM environments WHERE id = ? AND owner_id = ?').run(id, owner); this.#record(owner, id, 'environment.deleted', env.revision); })();
    this.onChanged();
  }
  assert(owner: string, reference?: { id: string; revision: number }) {
    if (!reference) return;
    const env = this.get(owner, reference.id);
    if (!env.enabled || env.revision !== reference.revision) throw new ApiError('environment_changed', 409, 'Environment configuration changed or was disabled; create a new session');
    this.#connections(owner, env.connections);
  }
  binding(owner: string, instanceId: string) {
    const id = this.bindingId(instanceId);
    return id ? this.get(owner, id) : undefined;
  }
  bindingId(instanceId: string) {
    const row = this.db.prepare<[string], { environment_id: string }>('SELECT environment_id FROM instance_environments WHERE instance_id = ?').get(instanceId);
    return row?.environment_id;
  }
  bind(owner: string, instanceId: string, id?: string | null) {
    if (id) { this.assert(owner, this.get(owner, id)); this.db.prepare('INSERT INTO instance_environments VALUES (?, ?) ON CONFLICT(instance_id) DO UPDATE SET environment_id = excluded.environment_id').run(instanceId, id); }
    else this.db.prepare('DELETE FROM instance_environments WHERE instance_id = ?').run(instanceId);
  }
  audit(owner: string) { return this.db.prepare('SELECT subject_id AS subjectId, action, revision, created_at AS createdAt FROM environment_audit WHERE owner_id = ? ORDER BY id DESC LIMIT 100').all(owner); }
}
