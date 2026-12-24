import type { PluginSpec } from '@ganyx/contracts';
import { ApiError } from './errors';

/** Operator-owned content approvals. Reuse the immutable ResourceRevision digest, not another installation ledger. */
export function validateTrustedPluginDigests(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 128 || value.some(digest => typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) || new Set(value).size !== value.length)
    throw new Error('invalid_trusted_plugin_digests');
  return Object.freeze([...value]);
}

export const pluginHasHooks = (spec: PluginSpec) => spec.selection.some(id => id.startsWith(`${spec.name}:hook:`));

export function assertPluginTrust(spec: PluginSpec, digest: string, trusted: readonly string[]) {
  if (pluginHasHooks(spec) && !trusted.includes(digest))
    throw new ApiError('plugin_trust_required', 403, 'Plugin hook execution requires deployment approval of the exact resource version digest; ordinary publication does not grant server code execution permissions');
}
