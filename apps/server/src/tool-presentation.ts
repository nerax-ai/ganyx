import type { CortxPlugin, Tool } from '@cortx/sdk';
import { toolDescriptorSchema, type ToolPresentation, type ToolDescriptor } from '@ganyx/contracts';

// Public static author metadata only. This does not register code or grant execution authority.
const key = Symbol.for('ganyx.tool-presentation.v1');
export function attachToolDescriptor(plugin: CortxPlugin, tool: Pick<Tool, 'name' | 'inputSchema' | 'sideEffects'> & { presentation?: ToolPresentation }): CortxPlugin {
  const value = structuredClone(toolDescriptorSchema.parse({ name: tool.name, inputSchema: tool.inputSchema,
    sideEffects: tool.sideEffects ?? 'write', ...(tool.presentation ? { presentation: tool.presentation } : {}) }));
  Object.defineProperty(plugin.setup, key, { value });
  return plugin;
}
export function toolDescriptor(plugin: CortxPlugin): ToolDescriptor | undefined {
  const value = (plugin.setup as unknown as Record<symbol, ToolDescriptor>)[key];
  return value ? structuredClone(value) : undefined;
}
