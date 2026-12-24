import { AGENT_TOOL, AGENT_LIFECYCLE, defineContributionBinding, defineCortxPlugin, isAgentExtensionType, type CortxContributionConfig } from '@cortx/sdk';
import type { ExecutionRequest } from './execution';
import type { NetworkPolicy } from './network';
import { createHttpTool } from './http-tools';
import { ApiError } from './errors';
import { resourceTools, resourceToolNames } from './resource-authoring';
import { resourceSecrets } from './resources';
import { createPluginRuntime, type McpReadTools } from './plugin-runtime';
import { createBoundRedactor } from './redaction';
import { ExtensionCatalog } from './extensions';
import { createExtensionDomain } from './extension-domain';
import { createSubAgentPolicy, type SubAgentHost } from './sub-agent-policy';
import type { RunDecisionGuide } from './decision-guidance';

/** A per-Run native domain owns factories/effects; publication and ACL remain in ResourceService. */
export async function createResourceRuntime(request: ExecutionRequest, workingDirectory: string, network: NetworkPolicy, mcpReadTools: McpReadTools = {}, trustedPluginDigests: readonly string[] = [], extensions = new ExtensionCatalog(), host?: SubAgentHost, guide?: RunDecisionGuide) {
  if (!request.resources?.length && !request.definition.subAgents && !guide) return undefined;
  const resources = request.resources ?? [];
  const runtimeDomainId = `ganyx:${request.runId}`;
  const { project: projectDomain, selections } = await createExtensionDomain(resources, workingDirectory, runtimeDomainId, extensions, request.signal, request.assertResources, request.environmentConfiguration);
  const contributions: CortxContributionConfig[] = selections.filter(item => isAgentExtensionType(item.type)).map(({ use, options }) => ({ use, options })), names = new Set<string>();
  let plugins: Awaited<ReturnType<typeof createPluginRuntime>>;
  let subAgents: ReturnType<typeof createSubAgentPolicy> | undefined;
  try {
    for (const resource of resources) {
      request.signal.throwIfAborted(); request.assertResources?.();
      if (resource.spec.kind === 'extension') {
        continue;
      }
      if (resource.spec.kind === 'mcp' || resource.spec.kind === 'plugin') continue;
      const tools = resourceTools(resource.spec).map(operation => createHttpTool({ ...resource, spec: operation.spec }, network,
        () => { request.signal.throwIfAborted(); request.assertResources?.(); }, operation.request));
      for (const tool of tools) {
        if (names.has(tool.name)) throw new ApiError('duplicate_tool_name', 422, 'Agent has duplicate tool names; rename the resource tools');
        names.add(tool.name);
      }
      const id = `@ganyx/resource-${resource.resourceId}`;
      await projectDomain.register(defineCortxPlugin({
        manifest: { manifestVersion: 1, id, name: resource.name, version: `0.0.${resource.revision}`, runtime: { main: 'inline' },
          contributes: { [AGENT_TOOL]: tools.map(tool => ({ id: tool.name, executable: true })) } },
        setup(context) { for (const tool of tools) context.bind(defineContributionBinding(AGENT_TOOL, tool.name, () => tool)); },
      }));
      contributions.push(...tools.map(tool => ({ use: `${id}/${tool.name}` })));
    }
    plugins = await createPluginRuntime(request, workingDirectory, network, mcpReadTools, trustedPluginDigests, guide);
    if (plugins?.hasPrompts) guide?.enableSkills();
    if (plugins?.hasPrompts && resources.some(resource => resourceToolNames(resource.spec).includes('skill')))
      throw new ApiError('duplicate_tool_name', 422, 'A selected tool has the same name as a plugin skill tool');
    const scrub = createBoundRedactor([request.connection.apiKey, ...Object.values(request.environmentConfiguration ?? {}), ...resources.flatMap(resourceSecrets)], 'tool');
    if (request.definition.subAgents) {
      if (!host) throw new ApiError('sub_agent_unavailable', 422, 'A sub-agent requires a runtime host');
      subAgents = createSubAgentPolicy(request, host);
      await projectDomain.register(subAgents.plugin);
      contributions.push({ use: '@ganyx/sub-agent-policy/admission' }, { use: '@ganyx/sub-agent-policy/events' });
    }
    await projectDomain.register(defineCortxPlugin({
      manifest: { manifestVersion: 1, id: '@ganyx/result-policy', name: 'Bound credential redaction', version: '0.0.1', runtime: { main: 'inline' },
        contributes: { [AGENT_LIFECYCLE]: [{ id: 'redact', executable: true }] } },
      setup(context) { context.bind(defineContributionBinding(AGENT_LIFECYCLE, 'redact', () => ({
        afterToolExecute({ result }) { return { result: scrub(result) }; },
      }))); },
    }));
    contributions.push({ use: '@ganyx/result-policy/redact' });
    if (guide) {
      await projectDomain.register(defineCortxPlugin({
        manifest: { manifestVersion: 1, id: '@ganyx/decision-guidance', name: 'Optional finite decision guidance', version: '0.0.1', runtime: { main: 'inline' },
          contributes: { [AGENT_LIFECYCLE]: [{ id: 'tools', executable: true }, { id: 'advice', executable: true }] } },
        setup(context) {
          context.bind(defineContributionBinding(AGENT_LIFECYCLE, 'tools', () => guide.tools));
          context.bind(defineContributionBinding(AGENT_LIFECYCLE, 'advice', () => guide.advice));
        },
      }));
      contributions.push({ use: '@ganyx/decision-guidance/tools' }, { use: '@ganyx/decision-guidance/advice' });
    }
    return { projectDomain, contributions, plugins, assertChildrenComplete: () => subAgents?.assertComplete(),
      async close() { try { await projectDomain.close(); } finally { await plugins?.close(); } } };
  } catch (error) { try { await projectDomain.close(); } finally { await plugins?.close(); } throw error; }
}
