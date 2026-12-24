import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { CortxHostScope, createWorkspaceBoundary, type ProjectDomain } from '@cortx/runtime';
import { WebExtensionHost, createWebExtensionAssetResolver, type ReviewedWebExtensionAssets } from '@cortx/server/web-extension-host';
import { RUNTIME_COMMAND, WEB_EXTENSION, WORKSPACE_PROVIDER_CONTRIBUTION, type RuntimeCommand, type UiDirectory,
  type WorkspaceCapabilityProvider, type WorkspaceProviderBoundary } from '@cortx/sdk';
import type { InstanceService } from './instances';
import { effectiveResource, type ResourceService, type ResolvedResource } from './resources';
import { ExtensionCatalog } from './extensions';
import { createExtensionDomain } from './extension-domain';
import { ApiError } from './errors';
import { extensionConfigureSchema } from '@ganyx/contracts';

type NativeHost = { project: ProjectDomain; selections: Awaited<ReturnType<typeof createExtensionDomain>>['selections']; web: WebExtensionHost;
  commands: Map<string, { generation: number; command: RuntimeCommand }>; root: string };
type Entry = { id: string; owner: string; instance: string; signature: string; scope: CortxHostScope; pending: Promise<NativeHost>;
  ready: boolean; active: number; lastUsed: number; closing?: Promise<void> };

/** Derived per-instance native hosts, not a second resource/installation ledger. */
export class ExtensionHostService {
  readonly #entries = new Map<string, Entry>();
  readonly #retired = new Set<Entry>();
  #closed = false;
  #clock = 0;
  constructor(readonly instances: InstanceService, readonly resources: ResourceService, readonly catalog: ExtensionCatalog,
    readonly workspaceRoot: string) {}

  #reviews(resources: readonly ResolvedResource[]) {
    return this.catalog.reviewedAssets().filter(review => resources.some(resource => resource.spec.kind === 'extension'
      && resource.spec.pluginId === review.pluginId && resource.spec.version === review.version
      && resource.spec.contributions.some(item => item.use === review.reference)));
  }

  #snapshot(owner: string, id: string) {
    const { instance, revision } = this.instances.resolve(owner, id);
    const resources = this.resources.resolve(owner, revision.definition.resources, this.instances.environmentBindings(owner, instance.environmentId, instance.resourceBindings ?? {}, revision.definition.resources), { requireBindings: false, configurations: instance.extensionConfigurations });
    return { resources, signature: JSON.stringify({ instance, resources: resources.map(effectiveResource), assets: this.#reviews(resources) }) };
  }

  async #entry(owner: string, instance: string, expectedId?: string): Promise<{ entry: Entry; host: NativeHost }> {
    if (this.#closed) throw new ApiError('extension_host_closed', 503, 'Extension host is closed');
    const snapshot = this.#snapshot(owner, instance), key = `${owner}/${instance}`;
    let entry = this.#entries.get(key);
    if (entry && entry.signature !== snapshot.signature) { this.#retire(entry); entry = undefined; }
    if (expectedId && (!entry || entry.id !== expectedId)) throw new ApiError('extension_host_changed', 409, 'Extension host changed; reload');
    if (!entry) {
      if (this.#entries.size + this.#retired.size >= 128) {
        const idle = [...this.#entries.values()].filter(item => item.ready && !item.active).sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (!idle) throw new ApiError('extension_host_limit', 429, 'Extension hosts are in use or being cleaned up; retry later');
        await this.#retire(idle);
        return this.#entry(owner, instance, expectedId);
      }
      if (this.#closed) throw new ApiError('extension_host_closed', 503, 'Extension host is closed');
      const scope = new CortxHostScope(`ganyx:${owner}:${instance}:${randomUUID()}`, 'application');
      entry = { id: randomUUID(), owner, instance, signature: snapshot.signature, scope, pending: undefined!, ready: false, active: 0, lastUsed: ++this.#clock };
      const selected = entry;
      selected.pending = this.#assemble(selected, snapshot.resources).then(host => { selected.ready = true; return host; }).catch(error => {
        this.#retire(selected);
        throw error;
      });
      this.#entries.set(key, selected);
    }
    entry.lastUsed = ++this.#clock;
    const host = await entry.pending;
    this.#assert(entry);
    return { entry, host };
  }

  #assert(entry: Entry) {
    if (entry.scope.signal.aborted) throw new ApiError('extension_host_changed', 409, 'Extension host changed; reload');
    if (this.#snapshot(entry.owner, entry.instance).signature !== entry.signature) {
      this.#retire(entry);
      throw new ApiError('extension_host_changed', 409, 'Extension binding changed; reload');
    }
  }

  /** Internal assembly only; never accepts code or review declarations from HTTP. */
  async #assemble(entry: Entry, resources: readonly ResolvedResource[]): Promise<NativeHost> {
    const root = resolve(this.workspaceRoot, entry.owner, entry.instance);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const { project, selections } = await entry.scope.acquire(
      () => createExtensionDomain(resources, root, entry.scope.name, this.catalog, entry.scope.signal, () => this.#assert(entry)),
      ({ project }) => project.close());
    const reviews: ReviewedWebExtensionAssets[] = [];
    for (const review of this.#reviews(resources)) {
      if (!selections.some(item => item.type === WEB_EXTENSION && item.use === review.reference)) continue;
      const lease = await project.resolveContribution(WEB_EXTENSION, review.reference);
      reviews.push({ reference: review.reference, candidateFingerprint: lease.candidateFingerprint, root: review.root, files: review.files });
    }
    const web = await entry.scope.acquire(() => new WebExtensionHost(project, createWebExtensionAssetResolver(project, reviews, process.cwd()),
      { commands: false, webContributions: selections.filter(item => item.type === WEB_EXTENSION) }), host => host.close());
    const commandSelections = selections.filter(item => item.type === RUNTIME_COMMAND);
    const commands = await project.createCommands(commandSelections, entry.scope, { instanceId: entry.scope.name, workingDirectory: root });
    const commandMap = new Map<string, { generation: number; command: RuntimeCommand }>();
    for (const [index, selected] of commandSelections.entries()) {
      const lease = await project.resolveContribution(RUNTIME_COMMAND, selected.use);
      commandMap.set(selected.use, { generation: lease.generation, command: commands[index]! });
    }
    this.#assert(entry);
    return { project, selections, web, commands: commandMap, root };
  }

  async ui(owner: string, instance: string, expectedId?: string) {
    const { entry, host } = await this.#entry(owner, instance, expectedId);
    const basePath = `/v1/instances/${instance}/ui/${entry.id}`;
    const directory: UiDirectory = await host.web.directory(instance, host.selections.filter(item => item.type === WEB_EXTENSION).map(item => item.use), basePath);
    directory.commands = [...host.commands].map(([reference, { generation, command }]) => {
      const split = reference.lastIndexOf('/');
      return { owner: reference.slice(0, split), contributionId: reference.slice(split + 1), generation, name: command.name, description: command.description };
    });
    this.#assert(entry);
    return { id: entry.id, basePath, directory };
  }

  async execute(owner: string, instance: string, hostId: string, reference: string, generation: number, args: string, signal: AbortSignal) {
    const { entry, host } = await this.#entry(owner, instance, hostId), selected = host.commands.get(reference);
    if (!selected || selected.generation !== generation) throw new ApiError('extension_command_unavailable', 409, 'Command not selected or generation is stale');
    const operation = entry.scope.child(`command:${randomUUID()}`, 'application');
    entry.active++;
    operation.defer(() => { entry.active--; });
    const combined = AbortSignal.any([signal, operation.signal, AbortSignal.timeout(30_000)]);
    try {
      combined.throwIfAborted();
      const pending = Promise.resolve().then(() => selected.command.handler(args, { signal: combined, abort: () => operation.abort(new Error('Command aborted')) }));
      operation.defer(() => pending.then(() => {}, () => {}));
      await pending;
      combined.throwIfAborted(); this.#assert(entry);
    } finally { await operation.close(); }
  }

  async configure(owner: string, instance: string, hostId: string, reference: string, generation: number, raw: unknown) {
    const value = extensionConfigureSchema.parse(raw);
    const { entry, host } = await this.#entry(owner, instance, hostId);
    const directory = await host.web.directory(instance, host.selections.filter(item => item.type === WEB_EXTENSION).map(item => item.use),
      `/v1/instances/${instance}/ui/${entry.id}`);
    this.#assert(entry);
    const contribution = directory.extensions.find(item => `${item.owner}/${item.contributionId}` === reference && item.generation === generation);
    if (!contribution) throw new ApiError('extension_configuration_unavailable', 409, 'UI contribution is unselected, unreviewed or from a stale generation');
    if (contribution.owner !== value.pluginId) throw new ApiError('extension_configuration_denied', 403, 'A UI can only modify its own Extension instance configuration');
    const { instance: current, revision } = this.instances.resolve(owner, instance);
    const resources = this.resources.resolve(owner, revision.definition.resources, current.resourceBindings ?? {}, { requireBindings: false, configurations: current.extensionConfigurations });
    const resource = resources.find(item => item.spec.kind === 'extension' && item.spec.pluginId === value.pluginId);
    if (!resource) throw new ApiError('extension_configuration_unavailable', 409, 'Extension not selected');
    this.instances.update(owner, instance, { extensionConfigurations: { ...current.extensionConfigurations,
      [resource.resourceId]: { revision: resource.revision, configuration: value.configuration } } });
    return { ok: true as const };
  }

  async asset(owner: string, instance: string, hostId: string, plugin: string, contribution: string, generation: number, id: string, digest: string) {
    const { entry, host } = await this.#entry(owner, instance, hostId);
    if (!host.selections.some(item => item.type === WEB_EXTENSION && item.use === `${plugin}/${contribution}`)) return undefined;
    const asset = await host.web.asset(plugin, contribution, generation, id, digest);
    this.#assert(entry);
    return asset;
  }

  async watch(owner: string, instance: string, hostId: string) {
    const { entry, host } = await this.#entry(owner, instance, hostId);
    const scope = entry.scope.child(`watch:${randomUUID()}`, 'application');
    entry.active++;
    scope.defer(() => { entry.active--; });
    try {
      const subscription = await scope.acquire(() => host.project.registry.subscribe({ capacity: 16 }), async value => { await value.return(); });
      return { signal: scope.signal, subscription, close: () => scope.close() };
    } catch (error) { await scope.close(); throw error; }
  }

  /** Trusted adapter seam. Public workspace operations must construct their own validated actor/request context. */
  async withWorkspace<T>(owner: string, instance: string, hostId: string, reference: string,
    operation: (provider: WorkspaceCapabilityProvider, boundary: WorkspaceProviderBoundary, signal: AbortSignal) => Promise<T>) {
    const { entry, host } = await this.#entry(owner, instance, hostId);
    const selected = host.selections.find(item => item.type === WORKSPACE_PROVIDER_CONTRIBUTION && item.use === reference);
    if (!selected)
      throw new ApiError('workspace_provider_unavailable', 422, 'Workspace contribution not selected');
    const scope = entry.scope.child(`workspace:${randomUUID()}`, 'application');
    entry.active++;
    scope.defer(() => { entry.active--; });
    try {
      const boundary = await createWorkspaceBoundary({ root: host.root });
      const provider = await host.project.createWorkspaceCapabilityProvider(reference, scope, boundary, selected.options);
      scope.defer(() => provider.close?.());
      const result = await operation(provider, boundary, scope.signal);
      this.#assert(entry);
      return result;
    } finally { await scope.close(); }
  }

  /** Resource/Agent/instance changes use the same authorization service as Runs; no polling authorization cache. */
  revalidate() {
    for (const entry of this.#entries.values()) {
      try { this.#assert(entry); } catch { this.#retire(entry); }
    }
  }

  #retire(entry: Entry) {
    if (entry.closing) return entry.closing;
    if (this.#entries.get(`${entry.owner}/${entry.instance}`) === entry) this.#entries.delete(`${entry.owner}/${entry.instance}`);
    entry.scope.abort(new Error('Extension host revoked or rebound'));
    this.#retired.add(entry);
    entry.closing = (async () => {
      await entry.pending.catch(() => undefined);
      await entry.scope.close();
      this.#retired.delete(entry);
    })();
    void entry.closing.catch(() => {}); // Failed cleanup stays owned in #retired and is reported at shutdown.
    return entry.closing;
  }

  async close() {
    this.#closed = true;
    for (const entry of this.#entries.values()) this.#retire(entry);
    await Promise.all([...this.#retired].map(entry => entry.closing));
  }
}
