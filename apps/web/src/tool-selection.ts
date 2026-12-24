import { extensionSpecSchema, type extensionCatalogEntrySchema, type ResourceReference, type ToolDescriptor } from '@ganyx/contracts';
import type { z } from 'zod';
import { LocalizedError, translate, type Locale } from './i18n';
import { collectPages, result, type Api } from './api';

type Entry = z.output<typeof extensionCatalogEntrySchema>;
export type CatalogTool = { key: string; label: string; description?: string; tool?: ToolDescriptor; sideEffects?: 'none' | 'read' | 'write' | 'destructive'; spec: z.output<typeof extensionSpecSchema> };
export function catalogToolChoices(entries: Entry[]): CatalogTool[] {
  return entries.flatMap(entry => entry.contributions.filter(item => item.type === 'agent.tool').map(item => ({
    key: `${entry.pluginId}@${entry.version}/${item.use}`, label: `${item.tool?.presentation?.title ?? item.use.split('/').at(-1)} · ${entry.version}`,
    description: item.tool?.presentation?.description ?? item.description ?? entry.description, sideEffects: item.sideEffects, tool: item.tool,
    spec: extensionSpecSchema.parse({ kind: 'extension', pluginId: entry.pluginId, version: entry.version, contributions: [{ use: item.use, options: item.defaultOptions ?? {} }] }),
  })));
}
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);

/** Use existing resource APIs, not another tool registry. Failed saves leave reusable private resources. */
export async function selectCatalogTools(api: Api, choices: CatalogTool[]): Promise<ResourceReference[]> {
  if (!choices.length) return [];
  const resources = await collectPages(async cursor => result(await api.client.GET('/v1/resources', { params: { query: { scope: 'mine', cursor, limit: 100 } } })));
  const references: ResourceReference[] = [];
  for (const choice of choices) {
    const matches = resources.filter(resource => resource.canManage && resource.enabled && canonical(resource.spec) === canonical(choice.spec));
    let reference: ResourceReference | undefined;
    for (const resource of matches.filter(item => item.publishedRevision > 0)) {
      const revision = result(await api.client.GET('/v1/resources/{id}/revisions/{revision}', { params: { path: { id: resource.id, revision: resource.publishedRevision } } }));
      if (!revision.revoked && canonical(revision.spec) === canonical(choice.spec)) { reference = { id: resource.id, revision: revision.revision }; break; }
    }
    if (!reference) {
      let resource = matches.find(item => item.publishedRevision === 0);
      if (!resource) {
        const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(choice.key)))).map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 10);
        const tool = choice.spec.contributions[0]!.use.split('/').at(-1)!.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 36);
        resource = result(await api.client.POST('/v1/resources', { body: { name: `tool-${tool}-${hash}`, description: choice.description?.slice(0, 2048) ?? '', spec: choice.spec } }));
        resources.push(resource);
      }
      const revision = result(await api.client.POST('/v1/resources/{id}/publish', { params: { path: { id: resource.id } }, body: { visibility: 'private' } }));
      if (revision.revoked || canonical(revision.spec) !== canonical(choice.spec)) throw new LocalizedError('error.toolChanged');
      reference = { id: resource.id, revision: revision.revision };
    }
    if (!references.some(item => item.id === reference!.id)) references.push(reference);
  }
  return references;
}
export const toolRiskLabel = (effect: string | undefined, locale: Locale = 'en') => translate(locale, effect === 'destructive' ? 'approval.riskDestructive'
  : effect === 'write' ? 'approval.riskWrite' : effect === 'read' || effect === 'none' ? 'approval.riskRead' : 'approval.riskUnknown');
