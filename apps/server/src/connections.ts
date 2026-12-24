import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { connectionSchema, type Connection, type CreateConnection, type UpdateConnection } from '@ganyx/contracts';
import type { SecretBox } from './secrets';
import { ApiError, notFound } from './errors';
import { endpointURL, type NetworkPolicy } from './network';
import { pageWindow, pageResult, type PageQuery } from './pagination';

type Row = { id: string; owner_id: string; name: string; protocol: CreateConnection['protocol']; base_url: string; model: string; capabilities: string; credential_revision: number; enabled: number; created_at: number; updated_at: number; group_ref: string | null };
export class ConnectionService {
  constructor(readonly db: Database.Database, readonly secrets: SecretBox, readonly network: NetworkPolicy, readonly onInvalidated: (owner: string, id: string) => void = () => {}) {}
  #row(owner: string, id: string) {
    const row = this.db.prepare<[string, string], Row>('SELECT c.*,b.group_ref FROM connections c LEFT JOIN platform_model_bindings b ON c.id=b.id WHERE c.owner_id = ? AND c.id = ?').get(owner, id);
    if (!row) throw notFound();
    return row;
  }
  #dto(row: Row): Connection {
    const group = row.group_ref;
    const allowed = !group || !!this.db.prepare('SELECT 1 FROM platform_model_grants g JOIN users u ON g.user_id=u.id WHERE g.group_ref=? AND g.user_id=? AND u.enabled=1').get(group,row.owner_id);
    return connectionSchema.parse({ ...(group?{platformGroupRef:group}:{}), id: row.id, ownerId: row.owner_id, name: group ? row.model : row.name, protocol: group ? 'synax' : row.protocol, baseURL: row.base_url,
      model: row.model, capabilities: JSON.parse(row.capabilities), credentialRevision: row.credential_revision, enabled: !!row.enabled && allowed, createdAt: row.created_at, updatedAt: row.updated_at });
  }
  get(owner: string, id: string) { return this.#dto(this.#row(owner, id)); }
  page(owner: string, query: PageQuery = {}) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db.prepare<[string, number, string, number], Row>('SELECT c.*,b.group_ref FROM connections c LEFT JOIN platform_model_bindings b ON c.id=b.id WHERE c.owner_id=? AND (c.created_at,c.id)<(?,?) ORDER BY c.created_at DESC,c.id DESC LIMIT ?')
      .all(owner, time, id, limit + 1);
    return pageResult(rows.map(row => this.#dto(row)), limit, connection => [connection.createdAt, connection.id]);
  }
  bindPlatform(owner:string,group:{ref:string;id:string}){
    const id=this.db.transaction(()=>{
      if(!this.db.prepare('SELECT 1 FROM platform_model_grants WHERE group_ref=? AND user_id=?').get(group.ref,owner))
        throw new ApiError('model_not_granted',403,'This account is not authorized to use the platform model group');
      const row=this.db.prepare<[string,string],{id:string}>('SELECT c.id FROM connections c JOIN platform_model_bindings b ON c.id=b.id WHERE c.owner_id=? AND b.group_ref=?').get(owner,group.ref);
      if(row)return row.id;
      const now=Date.now();
      const id=randomUUID();
      // v1 connections.protocol is a NOT NULL three-value enum. The inert legacy value
      // is never dispatched: group_ref selects the Synax path and there is no credential or URL.
      // Do not cache member capabilities here; they may change independently in Synax.
      this.db.prepare("INSERT INTO connections(id,owner_id,name,protocol,base_url,model,capabilities,credential_revision,created_at,updated_at) VALUES(?,?,?,'openai-chat','',?,?,1,?,?)")
        .run(id,owner,'@platform:'+id,group.id,'[]',now,now);
      this.db.prepare('INSERT INTO platform_model_bindings(id,group_ref) VALUES(?,?)').run(id,group.ref);
      return id;
    }).immediate();
    return this.get(owner,id);
  }
  create(owner: string, input: CreateConnection) {
    const baseURL = endpointURL(input.baseURL, this.network).href, id = randomUUID(), now = Date.now();
    if (this.db.prepare('SELECT id FROM connections WHERE owner_id = ? AND name = ?').get(owner, input.name)) throw new ApiError('name_taken', 409, 'Connection name already exists');
    const envelope = this.secrets.seal(input.apiKey, { ownerId: owner, connectionId: `${id}:1` });
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO connections (id, owner_id, name, protocol, base_url, model, capabilities, credential_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, owner, input.name, input.protocol, baseURL, input.model, JSON.stringify(input.capabilities), 1, now, now);
      this.db.prepare('INSERT INTO connection_credentials (connection_id, revision, envelope) VALUES (?, ?, ?)').run(id, 1, envelope);
    }).immediate();
    return this.get(owner, id);
  }
  update(owner: string, id: string, input: UpdateConnection) {
    const row = this.#row(owner, id);
    if(row.group_ref)throw new ApiError('platform_connection',409,'Platform model groups are managed by administrators in Synax');
    const before = this.#dto(row), value = { ...before, ...input };
    if (this.db.prepare('SELECT id FROM connections WHERE owner_id = ? AND name = ? AND id <> ?').get(owner, value.name, id)) throw new ApiError('name_taken', 409, 'Connection name already exists');
    value.baseURL = endpointURL(value.baseURL, this.network).href;
    const runtimeChanged = input.apiKey !== undefined || value.protocol !== before.protocol || value.baseURL !== before.baseURL || value.model !== before.model ||
      JSON.stringify([...new Set(value.capabilities)].sort()) !== JSON.stringify([...new Set(before.capabilities)].sort()) || (!before.enabled && value.enabled);
    this.db.transaction(() => {
      if (runtimeChanged) {
        const previous = this.db.prepare<[string, number], { envelope: string }>('SELECT envelope FROM connection_credentials WHERE connection_id = ? AND revision = ?').get(id, row.credential_revision)!;
        const key = input.apiKey ?? this.secrets.open(previous.envelope, { ownerId: owner, connectionId: `${id}:${row.credential_revision}` });
        value.credentialRevision++;
        const envelope = this.secrets.seal(key, { ownerId: owner, connectionId: `${id}:${value.credentialRevision}` });
        this.db.prepare('UPDATE connection_credentials SET revoked = 1 WHERE connection_id = ?').run(id);
        this.db.prepare('INSERT INTO connection_credentials (connection_id, revision, envelope) VALUES (?, ?, ?)').run(id, value.credentialRevision, envelope);
      }
      this.db.prepare('UPDATE connections SET name = ?, protocol = ?, base_url = ?, model = ?, capabilities = ?, enabled = ?, credential_revision = ?, updated_at = ? WHERE id = ?')
        .run(value.name, value.protocol, value.baseURL, value.model, JSON.stringify([...new Set(value.capabilities)]), Number(value.enabled), value.credentialRevision, Date.now(), id);
    }).immediate();
    if (runtimeChanged || (before.enabled && !value.enabled)) this.onInvalidated(owner, id);
    return this.get(owner, id);
  }
  resolve(owner: string, id: string, revision: number) {
    const row = this.#row(owner, id);
    if (!row.enabled) throw new ApiError('connection_disabled', 409, 'Model connection is disabled');
    if(row.group_ref){
      const binding=this.#dto(row);
      if(!binding.enabled||revision!==row.credential_revision)throw new ApiError('model_not_granted',403,'Platform model group access was revoked');
      return {...binding,apiKey:''};
    }
    const credential = this.db.prepare<[string, number], { envelope: string; revoked: number }>('SELECT envelope, revoked FROM connection_credentials WHERE connection_id = ? AND revision = ?').get(id, revision);
    if (!credential || credential.revoked || revision !== row.credential_revision) throw new ApiError('credential_revoked', 409, 'Model credential revision was revoked');
    return { ...this.#dto(row), apiKey: this.secrets.open(credential.envelope, { ownerId: owner, connectionId: `${id}:${revision}` }) };
  }
}
