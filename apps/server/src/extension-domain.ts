import { ProjectDomain } from '@cortx/runtime';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend, type JsonObject } from '@nerax-ai/plugin';
import type { ResolvedResource } from './resources';
import { ExtensionCatalog } from './extensions';
import { ApiError } from './errors';
import { materializeConnectedTool } from './connected-tools';

/** Native Registry owns activation and effects; platform resources remain the only publication/ACL ledger. */
export async function createExtensionDomain(resources: readonly ResolvedResource[], root: string, runtimeDomainId: string,
  catalog: ExtensionCatalog, signal: AbortSignal, assertAllowed: () => void = () => {}, environment: Record<string, string> = {}) {
  const native = resources.filter(resource => resource.spec.kind === 'extension');
  const ids = new Set(native.map(resource => resource.spec.kind === 'extension' ? resource.spec.pluginId : ''));
  const mayCompose = (input: { requester: { pluginId: string }; provider?: { pluginId: string } }) =>
    ids.has(input.requester.pluginId) && (!input.provider || ids.has(input.provider.pluginId));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ root, runtimeDomainId,
    secretsBackend: new MemoryPluginSecretsBackend(runtimeDomainId) }), managerOptions: { authorizeService: mayCompose, authorizeEvent: mayCompose } });
  const selections = [];
  try {
    for (const resource of native) {
      signal.throwIfAborted(); assertAllowed();
      if (resource.spec.kind !== 'extension') continue;
      const entry = catalog.resolve(resource.spec);
      selections.push(...entry.selections);
      await project.register(materializeConnectedTool(entry.plugin, resource.binding, () => { signal.throwIfAborted(); assertAllowed(); }, environment), { enabled: false, configuration: resource.spec.configuration as JsonObject });
    }
    const operations = [];
    for (const id of ids) {
      signal.throwIfAborted(); assertAllowed();
      const mutation = await project.registry.enable(id);
      if (!mutation.accepted) throw new ApiError('extension_activation_failed', 422, 'Extension activation state conflict');
      operations.push(mutation.operation);
    }
    for (const operation of operations) {
      const result = await operation.wait();
      if (result.status !== 'succeeded' && result.status !== 'pending') throw new ApiError('extension_activation_failed', 422, 'Extension or its native dependencies failed to activate');
    }
    signal.throwIfAborted(); assertAllowed();
    const snapshot = await project.registry.snapshot();
    if ([...ids].some(id => snapshot.plugins[id]?.state !== 'active')) throw new ApiError('extension_activation_failed', 422, 'Extension or its native dependencies failed to activate');
    return { project, selections };
  } catch (error) { await project.close(); throw error; }
}
