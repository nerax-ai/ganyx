import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createResourceSchema, updateResourceSchema, resourceSchema, resourceRevisionSchema, resourceReferenceSchema, resourceBindingsSchema, extensionConfigurationsSchema,
  type Resource, type ResourceRevision, type ResourceReference, type EffectiveResource, type ResourceSpec, type ResourceBindings, type ExtensionConfigurations } from '@ganyx/contracts';
import { ApiError, notFound } from './errors';
import { endpointURL, type NetworkPolicy } from './network';
import { compileSchema } from './validation';
import { pageWindow, pageResult, type PageQuery } from './pagination';
import type { ToolConnectionService } from './tool-connections';
import { resourceTools, resourceToolNames } from './resource-authoring';
import { validatePluginSpec, pluginHasPrompts, pluginNeedsTools } from './plugin-resources';
import { assertPluginTrust } from './plugin-trust';
import { ExtensionCatalog } from './extensions';

type Row = { id: string; owner_id: string; name: string; description: string; spec: string; visibility: 'private' | 'public'; published_revision: number; enabled: number; created_at: number; updated_at: number };
type ToolBinding = { id: string; origin: string; revision: number; headers: Record<string, string>; configuration?: Record<string, string>; secrets?: Record<string, string> };
export type ResolvedResource = ResourceRevision & { selection?: string[]; binding?: ToolBinding; bindings?: Record<string, ToolBinding> };
export const resourceCredentials = (item: ResolvedResource) => [item.binding, ...Object.values(item.bindings ?? {})].flatMap(binding => [...Object.values(binding?.headers ?? {}), ...Object.values(binding?.secrets ?? {})]);
// Redacting ordinary configuration can obscure tool names and approval targets.
// Credentials belong in secrets or headers.
export const resourceSecrets = resourceCredentials;
export const effectiveResource = (item: ResolvedResource): EffectiveResource => ({ id: item.resourceId, revision: item.revision,
  ...(item.spec.kind === 'extension' ? { configuration: item.spec.configuration } : {}),
  ...(item.selection ? { selection: item.selection } : {}),
  ...(item.bindings && Object.keys(item.bindings).length ? { bindings: Object.fromEntries(Object.entries(item.bindings).map(([id, binding]) => [id, { id: binding.id, revision: binding.revision }])) } : {}),
  ...(item.binding ? { bindingId: item.binding.id, bindingRevision: item.binding.revision } : {}) });

/** Platform publication/ACL only. Native execution stays in Cortx. */
export class ResourceService {
  constructor(readonly db: Database.Database, readonly connections: ToolConnectionService, readonly network: NetworkPolicy, readonly onChanged: () => void, readonly trustedPluginDigests: readonly string[] = [], readonly extensions = new ExtensionCatalog()) {}
  needsTools(items: readonly ResolvedResource[]) {
    return items.some(({ spec }) => spec.kind === 'extension' ? this.extensions.resolve(spec).needsTools : spec.kind !== 'plugin' || pluginNeedsTools(spec));
  }
  #row(id: string) {
    const row = this.db.prepare<[string], Row>('SELECT * FROM resources WHERE id = ?').get(id);
    if (!row) throw notFound();
    return row;
  }
  #allowed(owner: string, row: Row) {
    return row.owner_id === owner || (row.published_revision > 0 && (row.visibility === 'public' || !!this.db.prepare('SELECT user_id FROM resource_grants WHERE resource_id = ? AND user_id = ?').get(row.id, owner)));
  }
  #manage(owner: string, id: string) { const row = this.#row(id); if (row.owner_id !== owner) throw notFound(); return row; }
  #dto(owner: string, row: Row): Resource {
    if (!this.#allowed(owner, row)) throw notFound();
    const published = owner === row.owner_id ? undefined : this.#revision(row.id, row.published_revision);
    return resourceSchema.parse({ id: row.id, ownerId: row.owner_id, name: published?.name ?? row.name, description: published?.description ?? row.description,
      spec: published?.spec ?? JSON.parse(row.spec), visibility: row.visibility, publishedRevision: row.published_revision, enabled: !!row.enabled,
      canManage: owner === row.owner_id, createdAt: row.created_at, updatedAt: row.updated_at });
  }
  get(owner: string, id: string) { return this.#dto(owner, this.#row(id)); }
  async validate(owner: string, id: string) {
    const spec = JSON.parse(this.#manage(owner, id).spec) as ResourceSpec;
    await this.#validate(spec);
    return { valid: true as const, tools: resourceToolNames(spec) };
  }
  page(owner: string, query: PageQuery & { scope?: 'mine' | 'discover' } = {}) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db.prepare<{ owner: string; scope: string; time: number; id: string; limit: number }, Row>(`SELECT * FROM resources r WHERE
      (created_at < @time OR (created_at = @time AND id < @id)) AND
      ((@scope = 'mine' AND owner_id = @owner) OR (@scope = 'discover' AND enabled = 1 AND published_revision > 0 AND
        (owner_id = @owner OR visibility = 'public' OR EXISTS (SELECT 1 FROM resource_grants g WHERE g.resource_id = r.id AND g.user_id = @owner))))
      ORDER BY created_at DESC, id DESC LIMIT @limit`).all({ owner, scope: query.scope ?? 'mine', time, id, limit: limit + 1 });
    return pageResult(rows.map(row => this.#dto(owner, row)), limit, row => [row.createdAt, row.id]);
  }
  async create(owner: string, raw: unknown) {
    const input = createResourceSchema.parse(raw);
    await this.#validate(input.spec); this.#unique(owner, input.name);
    const id = randomUUID(), now = Date.now();
    this.db.prepare('INSERT INTO resources (id, owner_id, name, description, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, owner, input.name, input.description, JSON.stringify(input.spec), now, now);
    return this.get(owner, id);
  }
  async update(owner: string, id: string, raw: unknown) {
    const input = updateResourceSchema.parse(raw);
    this.#manage(owner, id);
    if (input.spec) await this.#validate(input.spec);
    const before = this.#manage(owner, id);
    this.#unique(owner, input.name ?? before.name, id);
    this.db.prepare('UPDATE resources SET name = ?, description = ?, spec = ?, enabled = ?, updated_at = ? WHERE id = ?')
      .run(input.name ?? before.name, input.description ?? before.description, input.spec ? JSON.stringify(input.spec) : before.spec,
        input.enabled === undefined ? before.enabled : Number(input.enabled), Date.now(), id);
    if (input.enabled === false) this.onChanged();
    return this.get(owner, id);
  }
  async publish(owner: string, id: string, visibility: 'private' | 'public') {
    const row = this.#manage(owner, id);
    if (!row.enabled) throw new ApiError('resource_disabled', 409, 'Enable the resource first');
    await this.#validate(JSON.parse(row.spec));
    if (JSON.stringify(this.#manage(owner, id)) !== JSON.stringify(row)) throw new ApiError('resource_changed', 409, 'Resource changed during validation; retry publication');
    const result = this.#publish(row, visibility, JSON.parse(row.spec));
    this.onChanged();
    return result;
  }
  #publish(row: Row, visibility: 'private' | 'public', spec: ResourceSpec) {
    return this.db.transaction(() => {
      const revision = row.published_revision + 1, createdAt = Date.now();
      const snapshot: ResourceRevision = { resourceId: row.id, revision, name: row.name, description: row.description, spec, revoked: false,
        digest: createHash('sha256').update(JSON.stringify(spec)).digest('hex'), createdAt };
      this.db.prepare('INSERT INTO resource_revisions (resource_id, revision, snapshot) VALUES (?, ?, ?)').run(row.id, revision, JSON.stringify(snapshot));
      this.db.prepare('UPDATE resources SET published_revision = ?, visibility = ?, updated_at = ? WHERE id = ?').run(revision, visibility, createdAt, row.id);
      return snapshot;
    }).immediate();
  }
  async rollback(owner: string, id: string, revision: number) {
    this.#manage(owner, id);
    const previous = this.#revision(id, revision);
    await this.#validate(previous.spec);
    const row = this.#manage(owner, id);
    if (!row.enabled || this.#revision(id, revision).revoked) throw new ApiError('resource_revoked', 409, 'Resource or target revision was revoked; rollback is unavailable');
    return this.db.transaction(() => {
      this.#unique(owner, previous.name, id);
      const snapshot = this.#publish({ ...row, name: previous.name, description: previous.description }, row.visibility, previous.spec);
      this.db.prepare('UPDATE resources SET name = ?, description = ?, spec = ? WHERE id = ?').run(previous.name, previous.description, JSON.stringify(previous.spec), id);
      return snapshot;
    }).immediate();
  }
  revision(owner: string, id: string, revision: number) { this.get(owner, id); return this.#revision(id, revision); }
  revisions(owner: string, id: string, query: PageQuery = {}) {
    this.get(owner, id);
    const { limit, time } = pageWindow(query);
    const rows = this.db.prepare<[string, number, number], { snapshot: string; revoked: number }>('SELECT snapshot, revoked FROM resource_revisions WHERE resource_id = ? AND revision < ? ORDER BY revision DESC LIMIT ?').all(id, time, limit + 1);
    return pageResult(rows.map(row => resourceRevisionSchema.parse({ ...JSON.parse(row.snapshot), revoked: !!row.revoked })), limit, row => [row.revision, id]);
  }
  revoke(owner: string, id: string, revision: number) {
    this.#manage(owner, id); this.#revision(id, revision);
    this.db.prepare('UPDATE resource_revisions SET revoked = 1 WHERE resource_id = ? AND revision = ?').run(id, revision);
    this.onChanged();
    return this.#revision(id, revision);
  }
  grant(owner: string, id: string, userId: string, allowed: boolean) {
    this.#manage(owner, id);
    if (!this.db.prepare('SELECT id FROM users WHERE id = ?').get(userId)) throw notFound();
    if (allowed) this.db.prepare('INSERT INTO resource_grants VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, userId);
    else this.db.prepare('DELETE FROM resource_grants WHERE resource_id = ? AND user_id = ?').run(id, userId);
    this.onChanged();
  }
  grants(owner: string, id: string, query: PageQuery = {}) {
    this.#manage(owner, id);
    const { limit, time, id: cursorId } = pageWindow(query);
    const rows = this.db.prepare<[string, number, string, number], { userId: string; username: string }>(`SELECT g.user_id AS userId, u.username
      FROM resource_grants g JOIN users u ON u.id = g.user_id WHERE g.resource_id = ? AND (? > 0 OR g.user_id < ?) ORDER BY g.user_id DESC LIMIT ?`)
      .all(id, time, cursorId, limit + 1);
    return pageResult(rows, limit, row => [0, row.userId]);
  }
  #revision(id: string, revision: number): ResourceRevision {
    const row = this.db.prepare<[string, number], { snapshot: string; revoked: number }>('SELECT snapshot, revoked FROM resource_revisions WHERE resource_id = ? AND revision = ?').get(id, revision);
    if (!row) throw notFound();
    return resourceRevisionSchema.parse({ ...JSON.parse(row.snapshot), revoked: !!row.revoked });
  }
  resolve(owner: string, references: readonly ResourceReference[], rawBindings: ResourceBindings, options: { requireBindings?: boolean; configurations?: ExtensionConfigurations } = {}): ResolvedResource[] {
    const bindings = resourceBindingsSchema.parse(rawBindings);
    const configurations = extensionConfigurationsSchema.parse(options.configurations ?? {});
    const ids = new Set(references.map(ref => ref.id));
    if (ids.size !== references.length || Object.keys(bindings).some(id => !ids.has(id))) throw new ApiError('invalid_resource_binding', 422, 'Resource bindings contain duplicate or unselected resources');
    if (Object.keys(configurations).some(id => !ids.has(id))) throw new ApiError('invalid_extension_configuration', 422, 'Instance configuration references an unselected resource');
    const names = new Set<string>(), pluginNames = new Set<string>(), extensionIds = new Set<string>();
    const addToolNames = (spec: ResourceSpec) => {
      for (const name of resourceToolNames(spec)) {
        if (names.has(name)) throw new ApiError('duplicate_tool_name', 422, 'The Agent has duplicate tool names; rename the resource tool');
        names.add(name);
      }
    };
    let roleSelected = false, hasPrompts = false;
    const result = references.map(raw => {
      const reference = resourceReferenceSchema.parse(raw), row = this.#row(reference.id);
      if (!this.#allowed(owner, row)) throw notFound();
      const revision = this.#revision(reference.id, reference.revision);
      if (!row.enabled || revision.revoked) throw new ApiError('resource_revoked', 409, 'Resource or revision was revoked');
      if (revision.spec.kind === 'extension') {
        if (reference.selection) throw new ApiError('invalid_resource_binding', 422, 'Extensions are selected through native contribution configuration and do not accept Plugin internal selections');
        const override = configurations[reference.id];
        if (override && override.revision !== reference.revision) throw new ApiError('extension_configuration_changed', 422, 'Instance extension configuration belongs to an old resource revision; explicitly reset or update it');
        const spec = override ? { ...revision.spec, configuration: override.configuration } : revision.spec;
        const { connectionRequirement } = this.extensions.resolve(spec), bindingId = bindings[reference.id];
        if (bindingId !== undefined && (typeof bindingId !== 'string' || !connectionRequirement)) throw new ApiError('invalid_resource_binding', 422, 'Extension does not declare a matching connection binding requirement');
        if (!bindingId && connectionRequirement && options.requireBindings !== false) throw new ApiError('resource_binding_required', 409, 'Bind your own connection for the code tool');
        const binding = typeof bindingId === 'string' && connectionRequirement ? this.connections.resolveNative(owner, bindingId, connectionRequirement) : undefined;
        if (extensionIds.has(revision.spec.pluginId)) throw new ApiError('conflicting_extension', 422, 'An Agent can bind only one version and configuration of a native Extension; combine contribution selections');
        extensionIds.add(revision.spec.pluginId);
        return { ...revision, spec, ...(binding ? { binding } : {}) };
      }
      if (configurations[reference.id]) throw new ApiError('invalid_extension_configuration', 422, 'Only native Extensions support instance configuration');
      if (revision.spec.kind === 'plugin') {
        const published = revision.spec;
        if (reference.selection?.some(id => !published.selection.includes(id))) throw new ApiError('invalid_plugin_selection', 422, 'An Agent may only narrow the published Plugin resource selection');
        const spec = { ...published, selection: reference.selection ?? published.selection };
        if (published.mcp) spec.mcp = Object.fromEntries(Object.entries(published.mcp).filter(([id]) => spec.selection.includes(id)));
        if (spec.role && !spec.selection.includes(spec.role)) delete spec.role;
        assertPluginTrust(spec, revision.digest, this.trustedPluginDigests);
        if (pluginNames.has(spec.name) || (roleSelected && spec.role)) throw new ApiError('conflicting_plugin', 422, 'Plugin namespace is duplicated or multiple Agent roles are bound');
        pluginNames.add(spec.name); roleSelected ||= !!spec.role; hasPrompts ||= pluginHasPrompts(spec);
        const provided = bindings[reference.id] ?? {};
        if (typeof provided === 'string' || Object.keys(provided).some(id => !Object.hasOwn(spec.mcp ?? {}, id)))
          throw new ApiError('invalid_resource_binding', 422, 'Bind a tool connection separately for each selected Plugin MCP service');
        const selectedBindings: Record<string, ToolBinding> = {};
        for (const [id, settings] of Object.entries(spec.mcp ?? {})) {
          const bindingId = provided[id];
          if (!bindingId && settings.credentialRequired && options.requireBindings !== false) throw new ApiError('resource_binding_required', 409, 'Bind your own tool connection for each MCP service');
          if (bindingId) selectedBindings[id] = this.connections.resolve(owner, bindingId, undefined);
        }
        addToolNames(spec);
        return { ...revision, spec, bindings: selectedBindings, ...(reference.selection ? { selection: reference.selection } : {}) };
      }
      if (reference.selection) throw new ApiError('invalid_resource_selection', 422, 'Only Plugins support internal resource selection');
      addToolNames(revision.spec);
      const bindingId = bindings[reference.id];
      if (bindingId !== undefined && typeof bindingId !== 'string') throw new ApiError('invalid_resource_binding', 422, 'A standalone tool resource must bind a tool connection directly');
      const requiresCredential = revision.spec.credentialRequired || (revision.spec.kind === 'openapi' && resourceTools(revision.spec).some(tool => tool.spec.credentialRequired));
      if (!bindingId && requiresCredential && options.requireBindings !== false) throw new ApiError('resource_binding_required', 409, 'Bind your own tool connection; author credentials cannot be used');
      const binding = bindingId ? this.connections.resolve(owner, bindingId, new URL(revision.spec.baseURL).origin) : undefined;
      return { ...revision, ...(binding ? { binding } : {}) };
    });
    if (hasPrompts && names.has('skill')) throw new ApiError('duplicate_tool_name', 422, 'A tool conflicts with the Plugin skill tool name');
    return result;
  }
  revalidate(owner: string, resources: readonly EffectiveResource[]) {
    for (const reference of resources) {
      const binding = reference.bindings ? Object.fromEntries(Object.entries(reference.bindings).map(([id, value]) => [id, value.id])) : reference.bindingId;
      const [resolved] = this.resolve(owner, [{ id: reference.id, revision: reference.revision, ...(reference.selection ? { selection: reference.selection } : {}) }], binding ? { [reference.id]: binding } : {},
        { configurations: reference.configuration ? { [reference.id]: { revision: reference.revision, configuration: reference.configuration } } : {} });
      if (reference.bindingRevision !== resolved!.binding?.revision) throw new ApiError('tool_credential_revoked', 409, 'Tool credential revision was revoked');
      for (const [id, expected] of Object.entries(reference.bindings ?? {})) {
        if (resolved!.bindings?.[id]?.revision !== expected.revision) throw new ApiError('tool_credential_revoked', 409, 'Plugin tool credential revision was revoked');
      }
    }
  }
  async #validate(spec: ResourceSpec) {
    resourceToolNames(spec);
    if (spec.kind === 'extension') { this.extensions.resolve(spec); return; }
    if (spec.kind === 'plugin') return validatePluginSpec(spec, this.network);
    endpointURL(spec.baseURL, this.network);
    if (spec.kind === 'mcp') return;
    for (const { spec: tool } of resourceTools(spec)) {
      if (tool.inputSchema.type !== 'object') throw new ApiError('invalid_schema', 422, 'Tool inputSchema must be an object');
      compileSchema(tool.inputSchema);
      if (tool.outputSchema) compileSchema(tool.outputSchema);
    }
  }
  #unique(owner: string, name: string, except = '') {
    if (this.db.prepare('SELECT id FROM resources WHERE owner_id = ? AND name = ? AND id <> ?').get(owner, name, except)) throw new ApiError('name_taken', 409, 'Resource name already exists');
  }
}
