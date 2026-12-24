import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createToolConnectionSchema, updateToolConnectionSchema, toolConnectionSchema, secretHeadersSchema } from '@ganyx/contracts';
import { ApiError, notFound } from './errors';
import type { SecretBox } from './secrets';
import { endpointURL, type NetworkPolicy } from './network';
import { pageWindow, pageResult, type PageQuery } from './pagination';
import { validateConnectedFields, type ConnectionRequirement } from './connected-tools';

type Row = { id: string; owner_id: string; name: string; origin: string; envelope: string; revision: number; enabled: number; created_at: number; updated_at: number };
export class ToolConnectionService {
  constructor(readonly db: Database.Database, readonly secrets: SecretBox, readonly network: NetworkPolicy, readonly onChanged: () => void,
    readonly requirements: () => ConnectionRequirement[] = () => []) {}
  #settings(id: string) { return this.db.prepare<[string], { kind: string; configuration: string }>('SELECT * FROM tool_connection_settings WHERE connection_id = ?').get(id); }
  #row(owner: string, id: string) {
    const row = this.db.prepare<[string, string], Row>('SELECT * FROM tool_connections WHERE owner_id = ? AND id = ?').get(owner, id);
    if (!row) throw notFound();
    return row;
  }
  #dto(row: Row) {
    const settings = this.#settings(row.id);
    return toolConnectionSchema.parse({ id: row.id, ownerId: row.owner_id, name: row.name, origin: row.origin, revision: row.revision,
      enabled: !!row.enabled, createdAt: row.created_at, updatedAt: row.updated_at, ...(settings ? { kind: settings.kind, configuration: JSON.parse(settings.configuration) } : {}) });
  }
  get(owner: string, id: string) { return this.#dto(this.#row(owner, id)); }
  page(owner: string, query: PageQuery = {}) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db.prepare<[string, number, number, string, number], Row>('SELECT * FROM tool_connections WHERE owner_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(owner, time, time, id, limit + 1);
    return pageResult(rows.map(row => this.#dto(row)), limit, row => [row.createdAt, row.id]);
  }
  create(owner: string, raw: unknown) {
    const input = createToolConnectionSchema.parse(raw);
    if (endpointURL(input.origin, this.network).origin !== input.origin) throw new ApiError('invalid_origin', 422, 'Tool connections must bind an exact origin');
    this.#unique(owner, input.name);
    const kind = input.kind ?? 'http', configuration = input.configuration ?? {};
    const headers = kind === 'http' ? this.#headers(input.headers ?? {}) : input.secrets ?? {};
    if (kind === 'http' && (input.secrets || input.configuration) || kind !== 'http' && input.headers) throw new ApiError('invalid_tool_connection', 422, 'HTTP headers cannot be combined with code tool connection fields');
    if (kind !== 'http') this.#validate(kind, configuration, headers);
    const id = randomUUID(), now = Date.now();
    const envelope = this.secrets.seal(JSON.stringify(headers), { ownerId: owner, connectionId: `tool:${id}:1` });
    this.db.transaction(() => { this.db.prepare('INSERT INTO tool_connections (id, owner_id, name, origin, envelope, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
      .run(id, owner, input.name, input.origin, envelope, now, now);
      if (kind !== 'http') this.db.prepare('INSERT INTO tool_connection_settings VALUES (?, ?, ?)').run(id, kind, JSON.stringify(configuration));
      this.#audit(owner, id, 'connection.created', 1);
    })();
    return this.get(owner, id);
  }
  update(owner: string, id: string, raw: unknown) {
    const input = updateToolConnectionSchema.parse(raw), row = this.#row(owner, id);
    this.#unique(owner, input.name ?? row.name, id);
    const settings = this.#settings(id), kind = settings?.kind ?? 'http';
    if (kind === 'http' && (input.secrets || input.configuration) || kind !== 'http' && input.headers) throw new ApiError('invalid_tool_connection', 422, 'Connection fields do not match the connection type');
    const changed = input.headers !== undefined || input.secrets !== undefined || input.configuration !== undefined || (input.enabled === true && !row.enabled);
    let revision = row.revision, envelope = row.envelope;
    if (changed) {
      const headers = input.headers ?? input.secrets ?? this.#open(row);
      if (settings) this.#validate(kind, input.configuration ?? JSON.parse(settings.configuration), headers);
      revision++;
      envelope = this.secrets.seal(JSON.stringify(settings ? headers : this.#headers(headers)), { ownerId: owner, connectionId: `tool:${id}:${revision}` });
    }
    this.db.transaction(() => { this.db.prepare('UPDATE tool_connections SET name = ?, envelope = ?, revision = ?, enabled = ?, updated_at = ? WHERE id = ?')
      .run(input.name ?? row.name, envelope, revision, input.enabled === undefined ? row.enabled : Number(input.enabled), Date.now(), id);
      if (settings && input.configuration) this.db.prepare('UPDATE tool_connection_settings SET configuration = ? WHERE connection_id = ?').run(JSON.stringify(input.configuration), id);
      this.#audit(owner, id, 'connection.updated', revision);
    })();
    if (changed || input.enabled === false) this.onChanged();
    return this.get(owner, id);
  }
  // Native Plugin destinations are parsed asynchronously and checked by the execution host before any I/O.
  resolve(owner: string, id: string, origin: string | undefined, expectedRevision?: number) {
    const row = this.#row(owner, id);
    if (this.#settings(id)) throw new ApiError('tool_connection_type_mismatch', 422, 'This connection can only be used with a matching trusted code tool');
    if (!row.enabled || (expectedRevision !== undefined && expectedRevision !== row.revision)) throw new ApiError('tool_credential_revoked', 409, 'Tool connection or credential revision has been revoked');
    if (origin !== undefined && row.origin !== origin) throw new ApiError('tool_destination_mismatch', 422, 'Tool credentials cannot be used for another destination');
    return { id, origin: row.origin, revision: row.revision, headers: this.#open(row), configuration: {} as Record<string, string>, secrets: {} as Record<string, string> };
  }
  resolveNative(owner: string, id: string, requirement: ConnectionRequirement, expectedRevision?: number) {
    const row = this.#row(owner, id), settings = this.#settings(id);
    if (!row.enabled || expectedRevision !== undefined && row.revision !== expectedRevision) throw new ApiError('tool_credential_revoked', 409, 'Tool connection or credential revision has been revoked');
    if (settings?.kind !== requirement.kind) throw new ApiError('tool_connection_type_mismatch', 422, 'Connection type does not match the code tool');
    const configuration = JSON.parse(settings.configuration) as Record<string, string>, secrets = this.#open(row);
    validateConnectedFields(requirement, configuration, secrets);
    return { id, origin: row.origin, revision: row.revision, configuration, secrets, headers: {} as Record<string, string> };
  }
  #validate(kind: string, configuration: unknown, secrets: unknown) {
    const requirements = this.requirements().filter(item => item.kind === kind);
    if (!requirements.length) throw new ApiError('tool_connection_type_unknown', 422, 'The deployment does not provide this connection type');
    for (const requirement of requirements) validateConnectedFields(requirement, configuration, secrets);
  }
  remove(owner: string, id: string) {
    const row = this.#row(owner, id);
    this.db.transaction(() => { this.db.prepare('DELETE FROM tool_connections WHERE id = ? AND owner_id = ?').run(id, owner); this.#audit(owner, id, 'connection.deleted', row.revision); })();
    this.onChanged();
  }
  #audit(owner: string, id: string, action: string, revision: number) { this.db.prepare('INSERT INTO environment_audit (owner_id, subject_id, action, revision, created_at) VALUES (?, ?, ?, ?, ?)').run(owner, id, action, revision, Date.now()); }
  #open(row: Row): Record<string, string> { const value = JSON.parse(this.secrets.open(row.envelope, { ownerId: row.owner_id, connectionId: `tool:${row.id}:${row.revision}` })); return this.#settings(row.id) ? value : this.#headers(value); }
  #headers(value: Record<string, string>) { return Object.fromEntries(Object.entries(secretHeadersSchema.parse(value)).map(([key, header]) => [key.toLowerCase(), header])); }
  #unique(owner: string, name: string, except = '') {
    if (this.db.prepare('SELECT id FROM tool_connections WHERE owner_id = ? AND name = ? AND id <> ?').get(owner, name, except)) throw new ApiError('name_taken', 409, 'Tool connection name already exists');
  }
}
