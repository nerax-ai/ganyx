import { httpToolSpecSchema, openApiToolsSpecSchema, mcpToolsSpecSchema, pluginSpecSchema, extensionSpecSchema, nameSchema, type HttpToolSpec, type OpenApiToolsSpec, type McpToolsSpec, type PluginSpec, type ExtensionSpec, type ResourceSpec } from '@ganyx/contracts';
import type { z } from 'zod';
import { compileOpenApiTools } from './openapi-tools';
import type { HttpOperation } from './http-tools';
import { ApiError } from './errors';
import { AGENT_TOOL, defineCortxPlugin, defineContributionBinding, type Tool } from '@cortx/sdk';
import { compileSchema } from './validation';
import { attachToolDescriptor } from './tool-presentation';
import type { ToolPresentation } from '@ganyx/contracts';
export { defineConnectedTool, type ConnectedToolContext, type ConnectionRequirement } from './connected-tools';

/** Optional TypeScript spelling for the exact same configuration accepted by the HTTP resource API. */
export function defineHttpTool(input: Omit<z.input<typeof httpToolSpecSchema>, 'kind'>): HttpToolSpec {
  return httpToolSpecSchema.parse({ ...input, kind: 'http' });
}

export function defineOpenApiTools(input: Omit<z.input<typeof openApiToolsSpecSchema>, 'kind'>): OpenApiToolsSpec {
  return openApiToolsSpecSchema.parse({ ...input, kind: 'openapi' });
}

export function defineMcpTools(input: Omit<z.input<typeof mcpToolsSpecSchema>, 'kind'>): McpToolsSpec {
  const spec = mcpToolsSpecSchema.parse({ ...input, kind: 'mcp' });
  resourceToolNames(spec);
  return spec;
}

export function defineAgentPlugin(input: Omit<z.input<typeof pluginSpecSchema>, 'kind'>): PluginSpec {
  return pluginSpecSchema.parse({ ...input, kind: 'plugin' });
}

export function defineExtensionResource(input: Omit<z.input<typeof extensionSpecSchema>, 'kind'>): ExtensionSpec {
  return extensionSpecSchema.parse({ ...input, kind: 'extension' });
}

/** Common author spelling; the result is an ordinary native CortxPlugin, not another runtime contract. */
export function defineCodeTool(input: Tool & { pluginId: string; version: string; presentation?: ToolPresentation }) {
  const { pluginId, version, presentation, ...tool } = input;
  nameSchema.parse(tool.name);
  if (tool.inputSchema.type !== 'object') throw new ApiError('invalid_schema', 422, 'Tool inputSchema must be an object');
  compileSchema(tool.inputSchema);
  const schema = structuredClone(tool.inputSchema);
  return attachToolDescriptor(defineCortxPlugin({
    manifest: { manifestVersion: 1, id: pluginId, name: tool.name, version, runtime: { main: 'inline' },
      contributes: { [AGENT_TOOL]: [{ id: tool.name, executable: true }] } },
    setup(context) { context.bind(defineContributionBinding(AGENT_TOOL, tool.name, () => ({
      ...tool, sideEffects: tool.sideEffects ?? 'write', inputSchema: structuredClone(schema),
    }))); },
  }), { ...tool, presentation });
}

export function resourceToolNames(spec: ResourceSpec): string[] {
  // Native factories choose their runtime tool names. Cortx validates their composition on activation.
  if (spec.kind === 'extension') return [];
  const names = spec.kind === 'plugin'
    ? Object.entries(spec.mcp ?? {}).flatMap(([id, options]) => mcpToolNames(pluginMcpName(spec.name, id), options.tools))
    : spec.kind === 'mcp' ? mcpToolNames(spec.name, spec.tools)
    : resourceTools(spec).map(tool => tool.spec.name);
  if (new Set(names).size !== names.length) throw new ApiError('duplicate_tool_name', 422, 'Resource contains duplicate tool names');
  return names;
}

export const pluginMcpName = (name: string, resourceId: string) => `${name}_${resourceId.slice(`${name}:mcp:`.length)}`.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
const mcpToolNames = (name: string, tools: McpToolsSpec['tools']) => tools.map(tool => nameSchema.parse(tool.name ?? `${name}_${tool.wireName.toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`));

export function resourceTools(spec: HttpToolSpec | OpenApiToolsSpec): HttpOperation[] {
  return spec.kind === 'http' ? [{ spec }] : compileOpenApiTools(spec);
}
