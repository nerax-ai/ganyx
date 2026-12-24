import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { resolveAgentPlugin, type AgentPlugin, type PluginMcpResource } from '@cortx/runtime';
import { pluginFilesSchema, mcpToolsSpecSchema, type PluginSpec } from '@ganyx/contracts';
import { ApiError } from './errors';
import { endpointURL, type NetworkPolicy } from './network';
import { pluginMcpName } from './resource-authoring';

/** Native resource IDs are stable namespace/kind/name keys; this does not parse a manifest. */
export const pluginHasPrompts = (spec: PluginSpec) => spec.selection.some(id =>
  id.startsWith(`${spec.name}:skill:`) || id.startsWith(`${spec.name}:command:`));
export const pluginNeedsTools = (spec: PluginSpec) => pluginHasPrompts(spec) || Object.keys(spec.mcp ?? {}).length > 0;

/** Only declarative remote MCPs; placeholders describe caller credentials, never process.env lookup. */
function remoteDeclaration(resource: PluginMcpResource) {
  const { type = 'http', url, headers = {}, ...other } = resource.declaration;
  if (!['http', 'sse'].includes(String(type)) || typeof url !== 'string' || url.includes('${') || Object.keys(other).length ||
    !headers || typeof headers !== 'object' || Array.isArray(headers) ||
    Object.entries(headers).some(([key, value]) => !/^(authorization|api-key|x-[a-z0-9-]+)$/i.test(key) ||
      typeof value !== 'string' || !/^(?:Bearer )?\$\{[A-Z_][A-Z0-9_]*\}$/.test(value)))
    throw new ApiError('unsupported_plugin_mcp', 422, 'Plugin MCP supports HTTP/SSE with a fixed URL only; credential headers must declare placeholders and use the user’s own connection');
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new ApiError('unsupported_plugin_mcp', 422, 'Plugin MCP destination must be a fixed HTTP(S) URL without credentials, query parameters or fragments');
  return { type: type as 'http' | 'sse', url, headerNames: Object.keys(headers).map(key => key.toLowerCase()) };
}

export function pluginMcpSpec(resource: PluginMcpResource, spec: PluginSpec, network: NetworkPolicy) {
  const declaration = remoteDeclaration(resource), options = spec.mcp?.[resource.id];
  if (!options || (declaration.headerNames.length && !options.credentialRequired))
    throw new ApiError('invalid_plugin_mcp', 422, 'Each selected MCP service must explicitly select tools; credential headers require the user to bind a connection');
  endpointURL(declaration.url, network);
  return { spec: mcpToolsSpecSchema.parse({ ...options, kind: 'mcp', name: pluginMcpName(spec.name, resource.id).slice(0, 64), baseURL: declaration.url, transport: declaration.type }),
    requiredHeaders: declaration.headerNames };
}

function selectable(resource: AgentPlugin['resources'][number]) {
  if (resource.kind === 'hook') return resource.executable;
  if (resource.kind !== 'mcp') return true;
  try { remoteDeclaration(resource); return true; } catch { return false; }
}

/** Transport only: write ordinary UTF-8 files, then let Cortx interpret the original manifests. */
export async function withPluginFiles<T>(raw: unknown, use: (root: string) => Promise<T>): Promise<T> {
  const files = pluginFilesSchema.parse(raw), root = await realpath(await mkdtemp(join(tmpdir(), 'ganyx-plugin-import-')));
  try {
    for (const [path, content] of Object.entries(files)) {
      const destination = join(root, path);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await writeFile(destination, content, { flag: 'wx', mode: 0o600 });
    }
    return await use(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

export async function inspectPluginFiles(files: unknown) {
  try {
    return await withPluginFiles(files, async root => {
      const plugin = await resolveAgentPlugin(root);
      return { name: plugin.name, version: plugin.version, description: plugin.description, format: plugin.format,
        resources: plugin.resources.map(item => ({ id: item.id, name: item.name, kind: item.kind,
          path: relative(root, item.path), selectable: selectable(item), requiresTrust: item.kind === 'hook' })),
        diagnostics: plugin.diagnostics.map(item => ({ ...item, path: isAbsolute(item.path) ? relative(root, item.path) : item.path })) };
    });
  } catch { throw new ApiError('invalid_plugin', 422, 'Invalid plugin file, manifest or resource'); }
}

/** This validates declarations only; execution trust is a separate operator-owned boundary. */
export function assertPluginSelection(plugin: AgentPlugin, spec: PluginSpec, network: NetworkPolicy) {
  if (plugin.name !== spec.name) throw new ApiError('invalid_plugin', 422, 'Plugin name does not match the original manifest');
  const selected = spec.selection.map(id => plugin.resources.find(resource => resource.id === id));
  if (selected.some(resource => !resource)) throw new ApiError('invalid_plugin_selection', 422, 'Plugin contains an unknown resource selection');
  if (selected.some(resource => resource!.kind === 'hook' && !resource!.executable))
    throw new ApiError('unsupported_plugin_resource', 422, 'Selected plugin hook declaration has no native Cortx execution semantics and cannot be ignored during installation');
  if (Object.keys(spec.mcp ?? {}).some(id => !selected.some(item => item!.id === id && item!.kind === 'mcp')))
    throw new ApiError('invalid_plugin_mcp', 422, 'MCP configuration includes an unselected service');
  for (const item of selected) if (item!.kind === 'mcp') pluginMcpSpec(item!, spec, network);
  const roles = selected.filter(resource => resource!.kind === 'agent');
  if (roles.length > 1 || (roles.length === 1 && roles[0]!.id !== spec.role) || (spec.role && roles[0]?.id !== spec.role))
    throw new ApiError('invalid_plugin_role', 422, 'Exactly one plugin agent role must be explicitly selected and bound');
  if (spec.role) {
    const role = roles[0]!;
    if (role.kind === 'agent' && (role.skills ?? []).some(reference => !selected.some(item => item!.kind === 'skill' && (item!.id === reference || item!.name === reference))))
      throw new ApiError('invalid_plugin_selection', 422, 'Skills referenced by the plugin agent must be explicitly included in the same selection');
  }
}

export async function validatePluginSpec(spec: PluginSpec, network: NetworkPolicy) {
  try { await withPluginFiles(spec.files, async root => assertPluginSelection(await resolveAgentPlugin(root), spec, network)); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('invalid_plugin', 422, 'Invalid plugin file, manifest or resource');
  }
}
