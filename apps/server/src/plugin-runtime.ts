import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { installAgentPlugin, manageAgentPlugin, type PluginExecutionHost, type PluginConnectionInfo } from '@cortx/runtime';
import type { McpToolsSpec, PluginSpec } from '@ganyx/contracts';
import type { ExecutionRequest } from './execution';
import { resourceSecrets, type ResolvedResource } from './resources';
import { endpointURL, type NetworkPolicy } from './network';
import { createMcpTransport } from './mcp-transport';
import { resourceToolNames } from './resource-authoring';
import { compileSchema } from './validation';
import { createBoundRedactor } from './redaction';
import { ApiError } from './errors';
import { assertPluginSelection, pluginMcpSpec, withPluginFiles } from './plugin-resources';
import { assertPluginTrust, pluginHasHooks } from './plugin-trust';
import type { RunDecisionGuide } from './decision-guidance';

export type McpReadTools = Readonly<Record<string, readonly string[]>>;

/** Deployment-owned review, never accepted from an Agent, resource or Run payload. */
export function validateMcpReadTools(value: unknown, network: NetworkPolicy): McpReadTools {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 64 || JSON.stringify(value).length > 64_000)
    throw new Error('invalid_mcp_read_tools_policy');
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([endpoint, tools]) => {
    endpointURL(endpoint, network);
    if (new URL(endpoint).href !== endpoint || !Array.isArray(tools) || tools.length < 1 || tools.length > 64 ||
      tools.some(tool => typeof tool !== 'string' || !tool || tool.length > 128 || /[\x00-\x1f\x7f]/.test(tool)) || new Set(tools).size !== tools.length)
      throw new Error('invalid_mcp_read_tools_policy');
    return [endpoint, Object.freeze([...tools])];
  })));
}

export async function createPluginRuntime(request: ExecutionRequest, workingDirectory: string, network: NetworkPolicy, readTools: McpReadTools, trustedPluginDigests: readonly string[] = [], guide?: RunDecisionGuide) {
  const selected = request.resources?.filter((resource): resource is ResolvedResource & { spec: McpToolsSpec } => resource.spec.kind === 'mcp') ?? [];
  const plugins = request.resources?.filter((resource): resource is ResolvedResource & { spec: PluginSpec } => resource.spec.kind === 'plugin') ?? [];
  if (!selected.length && !plugins.length) return undefined;
  const root = await mkdtemp(join(workingDirectory, '.ganyx-plugins-')), registryPath = join(root, 'registry.json');
  const installations = new Map<string, { installId: string; resourceId: string; spec: McpToolsSpec; binding?: ResolvedResource['binding']; names: string[] }>();
  const pluginIds: string[] = [], resourceIds: string[] = [];
  const skills: { id: string; description?: string }[] = [];
  const hooks = new Set<string>();
  const namespaces = new Set(plugins.map(resource => resource.spec.name));
  let role: { plugin: string; id: string } | undefined, hasPrompts = false;
  const authorize = () => { request.signal.throwIfAborted(); request.assertResources?.(); };
  const scrub = createBoundRedactor([request.connection.apiKey, ...(request.resources ?? []).flatMap(resourceSecrets)]);
  const registerMcp = (installId: string, resourceId: string, spec: McpToolsSpec, binding?: ResolvedResource['binding'], requiredHeaders: string[] = []) => {
    if ((spec.credentialRequired && !binding) || requiredHeaders.some(header => !Object.hasOwn(binding?.headers ?? {}, header)))
      throw new ApiError('resource_binding_required', 409, 'MCP services require the user’s own complete credential bindings');
    if (binding && binding.origin !== new URL(spec.baseURL).origin)
      throw new ApiError('tool_destination_mismatch', 422, 'Tool credentials cannot be used for another destination');
    installations.set(`${installId}\0${resourceId}`, { installId, resourceId, spec, binding, names: resourceToolNames(spec) });
  };
  try {
    for (const [index, resource] of plugins.entries()) {
      authorize();
      assertPluginTrust(resource.spec, resource.digest, trustedPluginDigests);
      const installed = await withPluginFiles(resource.spec.files, sourcePath => installAgentPlugin({ registryPath, sourcePath,
        id: `ganyx-plugin-${index}`, creatorPrincipalId: request.ownerId, signal: request.signal }));
      assertPluginSelection(installed.plugin, resource.spec, network);
      await manageAgentPlugin({ registryPath, id: installed.id, creatorPrincipalId: request.ownerId, change: { selection: resource.spec.selection,
        ...(pluginHasHooks(resource.spec) || Object.keys(resource.spec.mcp ?? {}).length ? { trust: { granted: true, fingerprint: installed.fingerprint! } } : {}) } });
      for (const item of installed.plugin.resources) {
        if (item.kind === 'skill' && resource.spec.selection.includes(item.id)) skills.push({ id: item.id, description: item.description });
        if (item.kind === 'hook' && resource.spec.selection.includes(item.id)) hooks.add(`${installed.id}\0${item.id}`);
        if (item.kind !== 'mcp' || !resource.spec.selection.includes(item.id)) continue;
        const remote = pluginMcpSpec(item, resource.spec, network);
        registerMcp(installed.id, item.id, remote.spec, resource.bindings?.[item.id], remote.requiredHeaders);
      }
      pluginIds.push(installed.id); resourceIds.push(...resource.spec.selection);
      hasPrompts ||= installed.plugin.resources.some(item => resource.spec.selection.includes(item.id) && (item.kind === 'skill' || item.kind === 'command'));
      if (resource.spec.role) {
        if (role) throw new ApiError('conflicting_plugin', 422, 'Only one plugin agent role may be bound');
        role = { plugin: installed.id, id: resource.spec.role };
      }
      // Prompts need no executable trust. Hooks require operator-approved content; MCP uses the bounded host transport.
    }
    for (const [index, resource] of selected.entries()) {
      authorize();
      const source = join(root, String(index));
      await mkdir(source, { mode: 0o700 });
      let namespace = `ganyx-${index}`, suffix = 0;
      while (namespaces.has(namespace)) namespace = `ganyx-${index}-${++suffix}`;
      namespaces.add(namespace);
      // Generate only a declarative remote manifest. User paths, shell, env and code never enter this source.
      await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: namespace, mcpServers: { remote: {
        type: resource.spec.transport, url: resource.spec.baseURL,
      } } }), { mode: 0o600 });
      const installed = await installAgentPlugin({ registryPath, sourcePath: source, creatorPrincipalId: request.ownerId, signal: request.signal });
      await manageAgentPlugin({ registryPath, id: installed.id, creatorPrincipalId: request.ownerId,
        change: { trust: { granted: true, fingerprint: installed.fingerprint! } } });
      const mcp = installed.plugin.resources.find(item => item.kind === 'mcp');
      if (!mcp) throw new Error('MCP manifest did not resolve');
      registerMcp(installed.id, mcp.id, resource.spec, resource.binding);
      pluginIds.push(installed.id); resourceIds.push(mcp.id);
    }
    const reference = (installId: string, resourceId: string) => {
      authorize();
      const item = installations.get(`${installId}\0${resourceId}`);
      if (!item) throw new Error('MCP resource denied');
      return item;
    };
    const pluginHost: PluginExecutionHost = {
      env: {}, shell: '/bin/sh',
      authorize(input) {
        authorize();
        if (input.sessionId !== request.sessionId || input.principalId !== request.ownerId) return false;
        if (input.kind === 'hook') return hooks.has(`${input.installId}\0${input.resourceId}`);
        reference(input.installId, input.resourceId); return true;
      },
      mcp: {
        schema(input) {
          reference(input.installId, input.resourceId);
          compileSchema(input.schema);
          if (JSON.stringify(scrub(input.schema)) !== JSON.stringify(input.schema)) throw new Error('MCP Schema contains a bound credential');
          return true;
        },
        createTransport({ reference: ref, sessionId, signal }) {
          if (sessionId !== request.sessionId) throw new Error('MCP session denied');
          const { spec, binding } = reference(ref.installId, ref.resourceId);
          return createMcpTransport(spec, binding?.headers ?? {}, network, signal, authorize);
        },
        tool(input) {
          const { spec, names } = reference(input.installId, input.resourceId);
          const index = spec.tools.findIndex(tool => tool.wireName === input.wireName);
          if (index < 0) return false;
          const metadata = { description: input.description };
          if (JSON.stringify(scrub(metadata)) !== JSON.stringify(metadata))
            throw new Error('MCP metadata contains a bound credential');
          const approved = readTools[new URL(spec.baseURL).href]?.includes(input.wireName) === true;
          return { name: names[index]!, sideEffects: approved ? 'read' : 'write' };
        },
      },
    };
    const selectedSkills = guide ? new Set(await guide.skills(skills)) : undefined;
    authorize();
    return { registryPath, pluginHost, plugins: pluginIds, resourceIds: selectedSkills ? resourceIds.filter(id => !skills.some(skill => skill.id === id) || selectedSkills.has(id)) : resourceIds, role, hasPrompts,
      assertConnections(connections: PluginConnectionInfo[]) {
        authorize();
        for (const expected of installations.values()) {
          const connection = connections.find(item => item.installId === expected.installId && item.resourceId === expected.resourceId);
          if (!connection || connection.status !== 'ready' || [...connection.tools].sort().join('\0') !== [...expected.names].sort().join('\0'))
            throw new ApiError('mcp_activation_failed', 422, 'MCP resource is not ready, a tool is missing, or the security policy is not satisfied');
        }
      },
      close: () => rm(root, { recursive: true, force: true }),
    };
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}
