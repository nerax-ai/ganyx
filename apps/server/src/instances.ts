import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { instanceSchema, createInstanceSchema, updateInstanceSchema, type CreateInstance, type Instance, type UpdateInstance, type ResourceBindings, type ExtensionConfigurations } from '@ganyx/contracts';
import type { AgentService } from './agents';
import type { ConnectionService } from './connections';
import { ApiError, notFound } from './errors';
import { pageWindow, pageResult, type PageQuery } from './pagination';
import type { ResourceService } from './resources';
import { resolveFailureNotification } from './failure-notifications';
import type { EnvironmentService } from './environments';

type Row = { id: string; owner_id: string; agent_id: string; name: string; connection_id: string; resource_bindings: string; extension_configurations: string; failure_notification: string | null; revision: number; is_default: number; archived: number; created_at: number };
export class InstanceService {
  constructor(readonly db: Database.Database, readonly agents: AgentService, readonly connections: ConnectionService, readonly resources: ResourceService,
    readonly onArchived: (owner: string, id: string) => void = () => {}, readonly onChanged: () => void = () => {}, readonly environments?: EnvironmentService) {}
  #dto(row: Row): Instance {
    return instanceSchema.parse({ id: row.id, ownerId: row.owner_id, environmentId: this.environments?.bindingId(row.id), agentId: row.agent_id, name: row.name, connectionId: row.connection_id, resourceBindings: JSON.parse(row.resource_bindings), extensionConfigurations: JSON.parse(row.extension_configurations), ...(row.failure_notification ? { failureNotification: JSON.parse(row.failure_notification) } : {}), revision: row.revision, isDefault: !!row.is_default, archived: !!row.archived, createdAt: row.created_at });
  }
  get(owner: string, id: string) {
    const row = this.db.prepare<[string, string], Row>('SELECT * FROM instances WHERE owner_id = ? AND id = ?').get(owner, id);
    if (!row) throw notFound();
    return this.#dto(row);
  }
  page(owner: string, query: PageQuery & { agentId?: string; includeArchived?: boolean } = {}) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db.prepare<[string, number, number, string, number, string, string, number], Row>(`SELECT * FROM instances WHERE owner_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
      AND (? = 1 OR archived = 0) AND (? = '' OR agent_id = ?) ORDER BY created_at DESC, id DESC LIMIT ?`).all(owner, time, time, id, Number(!!query.includeArchived), query.agentId ?? '', query.agentId ?? '', limit + 1);
    return pageResult(rows.map(row => this.#dto(row)), limit, instance => [instance.createdAt, instance.id]);
  }
  create(owner: string, input: Omit<CreateInstance, 'isDefault'> & { isDefault?: boolean }) {
    input = createInstanceSchema.parse(input);
    const { revision } = this.#binding(owner, input.agentId, input.connectionId, input.revision, input.resourceBindings, input.extensionConfigurations, input.environmentId);
    if (input.failureNotification) resolveFailureNotification(this.resources, owner, input.failureNotification);
    const id = randomUUID();
    this.db.transaction(() => {
      if (this.db.prepare('SELECT id FROM instances WHERE owner_id = ? AND agent_id = ? AND name = ?').get(owner, input.agentId, input.name)) throw new ApiError('name_taken', 409, 'Instance name already exists');
      if (input.isDefault) this.db.prepare('UPDATE instances SET is_default = 0 WHERE owner_id = ? AND agent_id = ?').run(owner, input.agentId);
      this.db.prepare('INSERT INTO instances (id, owner_id, agent_id, name, connection_id, resource_bindings, extension_configurations, failure_notification, revision, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, owner, input.agentId, input.name, input.connectionId, JSON.stringify(input.resourceBindings ?? {}), JSON.stringify(input.extensionConfigurations ?? {}), input.failureNotification ? JSON.stringify(input.failureNotification) : null, revision.revision, input.isDefault ? 1 : 0, Date.now());
      this.environments?.bind(owner, id, input.environmentId);
    }).immediate();
    return this.get(owner, id);
  }
  update(owner: string, id: string, input: UpdateInstance) {
    input = updateInstanceSchema.parse(input);
    const before = this.get(owner, id), value = { ...before, ...input };
    if (input.failureNotification) resolveFailureNotification(this.resources, owner, input.failureNotification);
    if (input.environmentId !== undefined || input.revision !== undefined || input.connectionId !== undefined || input.resourceBindings !== undefined || input.extensionConfigurations !== undefined || (input.archived === false && before.archived)) this.#binding(owner, before.agentId, value.connectionId, value.revision, value.resourceBindings, value.extensionConfigurations, value.environmentId);
    if (value.archived && input.isDefault) throw new ApiError('invalid_default_instance', 400, 'An archived instance cannot be the default');
    this.db.transaction(() => {
      if (this.db.prepare('SELECT id FROM instances WHERE owner_id = ? AND agent_id = ? AND name = ? AND id <> ?').get(owner, before.agentId, value.name, id)) throw new ApiError('name_taken', 409, 'Instance name already exists');
      if (input.isDefault) this.db.prepare('UPDATE instances SET is_default = 0 WHERE owner_id = ? AND agent_id = ?').run(owner, before.agentId);
      this.db.prepare('UPDATE instances SET name = ?, connection_id = ?, resource_bindings = ?, extension_configurations = ?, failure_notification = ?, revision = ?, is_default = ?, archived = ? WHERE id = ?')
        .run(value.name, value.connectionId, JSON.stringify(value.resourceBindings ?? {}), JSON.stringify(value.extensionConfigurations ?? {}), value.failureNotification ? JSON.stringify(value.failureNotification) : null, value.revision, Number(!value.archived && value.isDefault), Number(value.archived), id);
      if (input.environmentId !== undefined) this.environments?.bind(owner, id, input.environmentId);
    }).immediate();
    if (value.archived && !before.archived) this.onArchived(owner, id);
    this.onChanged();
    return this.get(owner, id);
  }
  resolve(owner: string, id: string) {
    const instance = this.get(owner, id);
    if (instance.archived) throw new ApiError('instance_archived', 409, 'Instance is archived');
    return { instance, ...this.#binding(owner, instance.agentId, instance.connectionId, instance.revision, instance.resourceBindings, instance.extensionConfigurations, instance.environmentId) };
  }
  #binding(owner: string, agentId: string, connectionId: string, selectedRevision?: number, resourceBindings: ResourceBindings = {}, configurations: ExtensionConfigurations = {}, environmentId?: string | null) {
    const revision = this.agents.effectiveRevision(owner, agentId, selectedRevision);
    const connection = this.connections.get(owner, connectionId);
    if (!connection.enabled) throw new ApiError('connection_disabled', 409, 'Model connection is disabled');
    if (!connection.platformGroupRef && revision.definition.capabilities.some(value => !connection.capabilities.includes(value))) throw new ApiError('incompatible_model', 422, 'Model connection does not declare the capabilities required by the Agent');
    const selectedResources = this.resources.resolve(owner, revision.definition.resources, this.environmentBindings(owner, environmentId, resourceBindings, revision.definition.resources), { requireBindings: false, configurations });
    if (!connection.platformGroupRef && (revision.definition.subAgents || this.resources.needsTools(selectedResources)) && !connection.capabilities.includes('tools')) throw new ApiError('incompatible_model', 422, 'Selected resources or sub-agents require model tool calling capability');
    return { revision, connection };
  }
  environmentBindings(owner: string, environmentId: string | null | undefined, bindings: ResourceBindings, references: readonly { id: string }[]) {
    if (!environmentId) return bindings;
    const env = this.environments!.get(owner, environmentId);
    this.environments!.assert(owner, env);
    const selected = new Set(references.map(ref => ref.id));
    const inherited = Object.fromEntries(Object.entries(env.connections).filter(([id]) => selected.has(id)));
    for (const [id, value] of Object.entries(bindings)) if (inherited[id] !== undefined && JSON.stringify(inherited[id]) !== JSON.stringify(value)) throw new ApiError('environment_binding_conflict', 422, 'Environment and instance connection bindings conflict; retain only one binding');
    return { ...inherited, ...bindings };
  }
  default(owner: string, agentId: string) {
    const row = this.db.prepare<[string, string], Row>('SELECT * FROM instances WHERE owner_id = ? AND agent_id = ? AND is_default = 1').get(owner, agentId);
    if (!row) throw new ApiError('instance_binding_required', 409, 'Set your own default instance and model connection for this Agent first');
    return this.resolve(owner, row.id);
  }
}
