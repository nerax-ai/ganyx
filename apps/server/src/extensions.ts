import { normalizeManifestOrThrow, normalizeContributionDescriptors, validateOptions, type ContributionDescriptor, type JsonObject } from '@nerax-ai/plugin';
import { isAgentExtensionType, parseCortxContributionReference, RUNTIME_COMMAND, WEB_EXTENSION, WORKSPACE_PROVIDER_CONTRIBUTION, type CortxPlugin } from '@cortx/sdk';
import type { ExtensionSpec } from '@ganyx/contracts';
import { ApiError } from './errors';
import { assetReviewKey, validateExtensionAssets, type ExtensionAssetReview } from './extension-assets';
import { connectedDefinition } from './connected-tools';
import { toolDescriptor } from './tool-presentation';

type Entry = { plugin: CortxPlugin; descriptors: ContributionDescriptor[] };
export const isHostedExtensionType = (type: string) => isAgentExtensionType(type) || [RUNTIME_COMMAND, WEB_EXTENSION, WORKSPACE_PROVIDER_CONTRIBUTION].includes(type as never);

/** Deployment-provided native definitions, not an installer or a user-controlled trust grant. */
export class ExtensionCatalog {
  readonly #entries = new Map<string, Entry>();
  readonly #assets = new Map<string, ExtensionAssetReview>();
  constructor(plugins: readonly CortxPlugin[] = [], assets: readonly ExtensionAssetReview[] = [], readonly onChanged: () => void = () => {}) { this.install(plugins, assets); }
  /** Operator-only, additive hot loading. Existing code identities cannot be replaced under admitted Runs. */
  install(plugins: readonly CortxPlugin[], assets: readonly ExtensionAssetReview[] = []) {
    if (!Array.isArray(plugins) || plugins.length > 128) throw new Error('too_many_native_extensions');
    const staged = new Map<string, Entry>();
    const seen = new Set<string>();
    let retained = 0;
    for (const input of plugins) {
      const manifest = structuredClone(normalizeManifestOrThrow(input.manifest));
      if (manifest.id.startsWith('@ganyx/') || typeof input.setup !== 'function') throw new Error('invalid_native_extension');
      const key = `${manifest.id}@${manifest.version}`;
      if (seen.has(key)) throw new Error('duplicate_native_extension');
      seen.add(key);
      const descriptors = normalizeContributionDescriptors(manifest.contributes ?? {}).descriptors!;
      const existing = this.#entries.get(key);
      if (existing) {
        if (existing.plugin.setup !== input.setup || JSON.stringify(existing.plugin.manifest) !== JSON.stringify(manifest))
          throw new Error('immutable_native_extension');
        retained++;
      } else staged.set(key, { plugin: { manifest, setup: input.setup }, descriptors });
    }
    if (this.#entries.size + staged.size > 128) throw new Error('too_many_native_extensions');
    const reviews = validateExtensionAssets(assets), newReviews = new Map<string, ExtensionAssetReview>();
    for (const review of reviews) {
      const entry = staged.get(`${review.pluginId}@${review.version}`) ?? this.#entries.get(`${review.pluginId}@${review.version}`);
      if (!entry?.descriptors.some(item => item.type === WEB_EXTENSION && item.executable && review.reference === `${review.pluginId}/${item.id}`))
        throw new Error('invalid_extension_asset_reviews');
      const key = assetReviewKey(review), existing = this.#assets.get(key);
      if (existing && JSON.stringify(existing) !== JSON.stringify(review)) throw new Error('immutable_extension_asset_review');
      if (!existing) newReviews.set(key, review);
    }
    if (this.#assets.size + newReviews.size > 128) throw new Error('too_many_extension_asset_reviews');
    for (const [key, entry] of staged) this.#entries.set(key, entry);
    for (const [key, review] of newReviews) this.#assets.set(key, review);
    if (staged.size || newReviews.size) this.onChanged();
    return { added: staged.size, retained };
  }
  reviewedAssets() { return structuredClone([...this.#assets.values()]); }
  list() {
    return [...this.#entries.values()].map(({ plugin, descriptors }) => {
      const {manifest} = plugin, connected = connectedDefinition(plugin), requirement = connected?.connection, tool = toolDescriptor(plugin);
      return {
      pluginId:manifest.id, version:manifest.version, name:manifest.name, ...(manifest.description ? {description:manifest.description} : {}),
      ...(requirement ? {connectionRequirement:structuredClone(requirement)} : {}),
      contributions: descriptors.filter(item => item.executable && isHostedExtensionType(item.type)).map(item => ({
        use: `${manifest.id}/${item.id}`, type: item.type,
        ...(item.description || connected?.description ? { description: item.description ?? connected!.description } : {}),
        ...(tool && item.type === 'agent.tool' && item.id === tool.name ? { sideEffects: tool.sideEffects, tool } : {}),
        ...(item.schema ? { schema: structuredClone(item.schema) } : {}), ...(item.defaultOptions ? { defaultOptions: structuredClone(item.defaultOptions) } : {}),
      })),
    }; });
  }
  toolDescriptors(spec: ExtensionSpec) {
    const { plugin, selections } = this.resolve(spec), tool = toolDescriptor(plugin);
    if (!tool) return [];
    return selections.filter(item => item.type === 'agent.tool' && item.use === `${spec.pluginId}/${tool.name}`)
      .map(item => ({ ...tool, pluginId: spec.pluginId, version: spec.version, use: item.use }));
  }
  resolve(spec: ExtensionSpec) {
    const entry = this.#entries.get(`${spec.pluginId}@${spec.version}`);
    if (!entry) throw new ApiError('extension_unavailable', 422, 'The deployer did not provide this exact Extension version');
    const configuration = validateOptions(entry.plugin.manifest.config, spec.configuration);
    if (!configuration.ok || configuration.secretFields.length) throw new ApiError('invalid_extension_configuration', 422, 'Invalid Extension configuration; shared definitions cannot contain secrets, use a separate connection');
    for (const selection of spec.contributions) {
      let reference;
      try { reference = parseCortxContributionReference(selection.use); }
      catch { throw new ApiError('invalid_extension_contribution', 422, 'Extension contributions must use native canonical references'); }
      const descriptor = entry.descriptors.find(item => item.id === reference.contributionId);
      if (reference.pluginId !== spec.pluginId || !descriptor?.executable || !isHostedExtensionType(descriptor.type))
        throw new ApiError('invalid_extension_contribution', 422, 'Only executable contributions declared by the Extension and supported by the host can be selected');
      const options = validateOptions(descriptor.schema, selection.options, descriptor.defaultOptions);
      if (!options.ok || options.secretFields.length) throw new ApiError('invalid_extension_options', 422, 'Extension contribution configuration is invalid or contains non-shareable secret fields');
    }
    // Never expose the private deployment policy to a caller who could mutate a later Run's manifest.
    return { plugin: { manifest: structuredClone(entry.plugin.manifest), setup: entry.plugin.setup },
      connectionRequirement: connectedDefinition(entry.plugin)?.connection,
      selections: spec.contributions.map(selection => ({ use: selection.use, options: structuredClone(selection.options) as JsonObject,
        type: entry.descriptors.find(item => selection.use === `${spec.pluginId}/${item.id}`)!.type })),
      needsTools: spec.contributions.some(selection => entry.descriptors.some(item => item.type === 'agent.tool' && selection.use === `${spec.pluginId}/${item.id}`)) };
  }
}
