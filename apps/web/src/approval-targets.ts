import type { EffectiveResource } from '@ganyx/contracts';
import { LocalizedError } from './i18n';

type Binding = { id: string; revision: number };
export function approvalBindings(resources: readonly EffectiveResource[]): Binding[] {
  const bindings = resources.flatMap(resource => [
    ...(resource.bindingId && resource.bindingRevision ? [{ id: resource.bindingId, revision: resource.bindingRevision }] : []),
    ...Object.values(resource.bindings ?? {}),
  ]);
  return [...new Map(bindings.map(binding => [`${binding.id}@${binding.revision}`, binding])).values()];
}

// Never display a current connection as though it were the Run's frozen target.
export function approvalTarget(binding: Binding, connection: Binding & { name: string; origin: string; enabled: boolean }) {
  if (connection.id !== binding.id || connection.revision !== binding.revision || !connection.enabled)
    throw new LocalizedError('error.approvalTarget');
  return { ...binding, name: connection.name, origin: connection.origin };
}
