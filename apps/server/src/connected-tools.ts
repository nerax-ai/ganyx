import { AGENT_TOOL, defineContributionBinding, defineCortxPlugin, type CortxPlugin, type Tool } from '@cortx/sdk';
import { connectionRequirementSchema, nameSchema, type ToolPresentation } from '@ganyx/contracts';
import type { z } from 'zod';
import Ajv, { type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { createBoundRedactor } from './redaction';
import { ApiError } from './errors';
import { attachToolDescriptor } from './tool-presentation';

export type ConnectionRequirement = z.output<typeof connectionRequirementSchema>;
export type ConnectedToolContext = { origin: string; configuration: Readonly<Record<string, string>>; secrets: Readonly<Record<string, string>>; environment: Readonly<Record<string, string>> };
type Definition = Omit<Tool, 'execute'> & { pluginId: string; version: string; connection: ConnectionRequirement; presentation?: ToolPresentation;
  execute(input: Parameters<Tool['execute']>[0], tool: Parameters<Tool['execute']>[1], connection: ConnectedToolContext): ReturnType<Tool['execute']> };
// Setup metadata survives independently bundled authoring/deployment modules. It grants no trust:
// only operator-installed native Extensions reach this host in the first place.
const definitionKey = Symbol.for('ganyx.connected-tool.v1');
// These schemas are supplied by deployment-trusted native code, not tenant-authored resources.
const validators = new WeakMap<Record<string, unknown>, ValidateFunction>();
function compileTrusted(schema: Record<string, unknown>) {
  let compiled = validators.get(schema);
  if (!compiled) {
    const validator = new Ajv({ allErrors: false, ownProperties: true, strict: true, strictRequired: false });
    addFormats(validator, { mode: 'fast' });
    compiled = validator.compile(schema); validators.set(schema, compiled);
  }
  return compiled;
}

/** An author convenience producing an ordinary CortxPlugin. Only deployment-trusted code can register it. */
export function defineConnectedTool(input: Definition): CortxPlugin {
  const connection = structuredClone(connectionRequirementSchema.parse(input.connection));
  nameSchema.parse(input.name);
  compileTrusted(input.inputSchema); compileTrusted(connection.configurationSchema); compileTrusted(connection.secretSchema);
  if (connection.kind === 'http') throw new Error('reserved_connection_kind');
  const plugin = defineCortxPlugin({ manifest: { manifestVersion: 1, id: input.pluginId, name: input.name, version: input.version, runtime: { main: 'inline' },
    contributes: { [AGENT_TOOL]: [{ id: input.name, executable: true }] } }, setup() { throw new ApiError('connection_binding_required', 409, 'Code tools require a platform-scoped connection'); } });
  Object.defineProperty(plugin.setup, definitionKey, { value: Object.freeze({ ...input, inputSchema: structuredClone(input.inputSchema), connection }) });
  return attachToolDescriptor(plugin, input);
}
export const connectedDefinition = (plugin: CortxPlugin): Definition | undefined =>
  (plugin.setup as unknown as Record<symbol, Definition>)[definitionKey];

export function validateConnectedFields(requirement: ConnectionRequirement, configuration: unknown, secrets: unknown) {
  if (!compileTrusted(requirement.configurationSchema)(configuration) || !compileTrusted(requirement.secretSchema)(secrets))
    throw new ApiError('invalid_tool_connection', 422, 'Connection fields do not match the deployed tool declaration');
}

export function materializeConnectedTool(plugin: CortxPlugin, binding: { origin: string; configuration?: Record<string, string>; secrets?: Record<string, string> } | undefined,
  assertAllowed: () => void, environment: Record<string, string> = {}): CortxPlugin {
  const definition = connectedDefinition(plugin);
  if (!definition) return plugin;
  return { manifest: plugin.manifest, setup(context) {
    context.bind(defineContributionBinding(AGENT_TOOL, definition.name, () => ({ name: definition.name, description: definition.description,
      inputSchema: structuredClone(definition.inputSchema), sideEffects: definition.sideEffects ?? 'write',
      async execute(input, tool) {
        tool.signal?.throwIfAborted(); assertAllowed();
        if (!binding) throw new ApiError('connection_binding_required', 409, 'Bind the current user tool connection first');
        const scrub = createBoundRedactor([...Object.values(binding.secrets ?? {}), ...Object.values(environment)], 'tool');
        try {
          const output = await definition.execute(input, tool, { origin: binding.origin, configuration: structuredClone(binding.configuration ?? {}), secrets: structuredClone(binding.secrets ?? {}), environment: structuredClone(environment) });
          tool.signal?.throwIfAborted(); assertAllowed();
          return scrub(output);
        } catch (error) {
          tool.signal?.throwIfAborted(); assertAllowed();
          if (error instanceof ApiError) throw new ApiError(error.code, error.status, 'Tool execution failed; check connection, authorization and input');
          throw new ApiError('connected_tool_failed', 422, 'Tool execution failed; check connection, authorization and input');
        }
      },
    })));
  } };
}
