import { z } from 'zod';

export const healthSchema = z.object({
  service: z.literal('ganyx'),
  status: z.literal('ok'),
  stage: z.enum(['foundation', 'platform']),
}).strict().meta({ id: 'Health' });
export type Health = z.infer<typeof healthSchema>;

// HTTP view of the existing Cortx PortableArtifact, not a second resource/distribution format.
export const runArtifactSchema = z.object({
  schemaVersion: z.literal(1), artifactId: z.string().uuid(), projectId: z.string(), sessionId: z.string(),
  name: z.string(), mediaType: z.string(), size: z.number().int().nonnegative(), revision: z.number().int().positive(),
  state: z.enum(['available', 'trashed']), createdAt: z.number(), updatedAt: z.number(), trust: z.literal('untrusted'),
  source: z.object({ projectId: z.string(), sessionId: z.string().optional(), turnId: z.string().optional(), producingActionId: z.string().optional() }).strict(),
  renderer: z.object({ kind: z.enum(['text', 'markdown', 'structured', 'image', 'media', 'binary', 'active']), trust: z.literal('untrusted'),
    lineNavigation: z.literal(true).optional(), sanitized: z.literal(true).optional(), sandbox: z.literal('credentialless').optional() }).strict(),
}).strict().meta({ id: 'RunArtifact' });
export type RunArtifact = z.infer<typeof runArtifactSchema>;
export const createRunArtifactSchema = z.object({
  name: z.string().trim().min(1).max(200).refine(value => !/[\x00-\x1f\x7f/\\]/.test(value) && !['.', '..'].includes(value) &&
    [...value].every(point => { const code = point.codePointAt(0)!; return code < 0xd800 || code > 0xdfff; })),
  mediaType: z.string().max(128).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/).transform(value => value.toLowerCase()),
  contentBase64: z.string().min(4).max(Math.ceil(2 * 1024 * 1024 / 3) * 4),
}).strict();
export type CreateRunArtifact = z.input<typeof createRunArtifactSchema>;
export const runArtifactPreviewSchema = z.object({
  schemaVersion: z.literal(1), artifact: runArtifactSchema, content: z.string().optional(), contentBase64: z.string().optional(), csp: z.string(),
  sandbox: z.object({ credentialless: z.literal(true), allowScripts: z.literal(false), allowSameOrigin: z.literal(false) }).strict(),
}).strict().meta({ id: 'RunArtifactPreview' });

export const errorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }).strict(),
}).strict().meta({ id: 'ErrorResponse' });

export const userSchema = z.object({
  id: z.string(),
  username: z.string(),
  spaceId: z.string(),
  role: z.enum(['admin','user']).optional(),
}).strict().meta({ id: 'User' });
export type User = z.infer<typeof userSchema>;

export const usernameSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/);
export const registerSchema = z.object({ username: usernameSchema, password: z.string().min(12).max(1024).meta({ writeOnly: true }) }).strict();
export const loginSchema = z.object({ username: usernameSchema, password: z.string().max(1024).meta({ writeOnly: true }), mode: z.enum(['cookie', 'token']).default('cookie') }).strict();
export const authResponseSchema = z.object({ user: userSchema, platformTitle:z.string().optional(), csrfToken: z.string().optional(), token: z.string().optional(), expiresAt: z.number().optional() }).strict().meta({ id: 'AuthResponse' });
export const agentActionSchema = z.enum(['view', 'use', 'copy', 'edit', 'publish', 'manage']);
export type AgentAction = z.infer<typeof agentActionSchema>;
export const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
// Avoid an infinitely expanded recursive OpenAPI schema; the validator still accepts JSON only.
const isBoundedJson = (value: unknown) => {
  const pending = [{ value, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (++count > 10_000 || current.depth > 32) return false;
    const item = current.value;
    if (item === null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number') { if (!Number.isFinite(item)) return false; continue; }
    if (typeof item !== 'object' || (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype)) return false;
    for (const child of Object.values(item)) pending.push({ value: child, depth: current.depth + 1 });
  }
  return true;
};
export const jsonSchema = z.record(z.string(), z.unknown()).refine(isBoundedJson, 'Must be a JSON object within the size and depth limits');
const pluginSelectionSchema = z.array(z.string().min(1).max(512)).min(1).max(128).refine(ids => new Set(ids).size === ids.length, 'Resource selections must be unique');
export const resourceReferenceSchema = z.object({ id: z.string().min(1).max(128), revision: z.number().int().positive(), selection: pluginSelectionSchema.optional() }).strict();
export type ResourceReference = z.output<typeof resourceReferenceSchema>;
const pluginBindingsSchema = z.record(z.string().min(1).max(512), z.string().min(1).max(128))
  .refine(value => Object.keys(value).length <= 64, 'Too many Plugin service bindings');
export const resourceBindingsSchema = z.record(z.string().min(1).max(128), z.union([z.string().min(1).max(128), pluginBindingsSchema]))
  .refine(value => Object.keys(value).length <= 128, 'Too many resource bindings');
export type ResourceBindings = z.output<typeof resourceBindingsSchema>;
export const extensionConfigurationsSchema = z.record(z.string().min(1).max(128),
  z.object({ revision: z.number().int().positive(), configuration: jsonSchema }).strict())
  .refine(value => Object.keys(value).length <= 128 && new TextEncoder().encode(JSON.stringify(value)).length <= 128_000, 'Too many or oversized instance extension settings');
export type ExtensionConfigurations = z.output<typeof extensionConfigurationsSchema>;
export const httpToolSpecSchema = z.object({
  kind: z.literal('http'), name: nameSchema, description: z.string().max(2048).default(''),
  baseURL: z.url().max(2048), path: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_-]{0,1023}$/),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
  inputSchema: jsonSchema, outputSchema: jsonSchema.optional(),
  credentialRequired: z.boolean().default(false), sideEffects: z.enum(['read', 'write', 'destructive']).default('read'),
  response: z.enum(['json', 'text']).default('json'), timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
  maxResponseBytes: z.number().int().min(256).max(1_000_000).default(128_000),
}).strict().refine(value => value.method === 'GET' || value.sideEffects !== 'read', 'Mutating HTTP methods cannot be declared read-only tools');
export type HttpToolSpec = z.output<typeof httpToolSpecSchema>;
export const openApiToolsSpecSchema = z.object({
  kind: z.literal('openapi'), name: nameSchema, description: z.string().max(2048).default(''),
  baseURL: z.url().max(2048), document: jsonSchema,
  operations: z.array(z.object({ operationId: z.string().min(1).max(128), name: nameSchema.optional() }).strict()).min(1).max(64)
    .refine(value => new Set(value.map(item => item.operationId)).size === value.length, 'Operation references must be unique'),
  credentialRequired: z.boolean().default(false), timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
  maxResponseBytes: z.number().int().min(256).max(1_000_000).default(128_000),
}).strict();
export type OpenApiToolsSpec = z.output<typeof openApiToolsSpecSchema>;
export const mcpToolsSpecSchema = z.object({
  kind: z.literal('mcp'), name: nameSchema, description: z.string().max(2048).default(''),
  baseURL: z.url().max(2048), transport: z.enum(['http', 'sse']).default('http'),
  tools: z.array(z.object({ wireName: z.string().min(1).max(128).refine(value => !/[\x00-\x1f\x7f]/.test(value)), name: nameSchema.optional() }).strict()).min(1).max(64)
    .refine(value => new Set(value.map(item => item.wireName)).size === value.length, 'Remote tool references must be unique'),
  credentialRequired: z.boolean().default(false), timeoutMs: z.number().int().min(100).max(10_000).default(10_000),
  maxResponseBytes: z.number().int().min(256).max(1_000_000).default(128_000),
}).strict();
export type McpToolsSpec = z.output<typeof mcpToolsSpecSchema>;
const pluginMcpOptionsSchema = mcpToolsSpecSchema.pick({ tools: true, credentialRequired: true, timeoutMs: true, maxResponseBytes: true });
// A bounded upload of an unchanged standard Plugin directory, not another manifest format.
export const pluginFilesSchema = z.record(z.string().min(1).max(256).refine(path =>
  !/[\\:\x00-\x1f\x7f]/.test(path) && path.split('/').every(part => !!part && !['.', '..', '.git', 'node_modules', '.env', '.config', '.context'].includes(part))),
  z.string().max(128_000)).refine(files => Object.keys(files).length > 0 && Object.keys(files).length <= 256
    && new TextEncoder().encode(JSON.stringify(files)).length <= 512_000, 'Plugin file count or total size exceeds the limit');
export const pluginSpecSchema = z.object({
  kind: z.literal('plugin'), name: z.string().min(1).max(128), files: pluginFilesSchema,
  selection: pluginSelectionSchema,
  role: z.string().min(1).max(512).optional(),
  mcp: z.record(z.string().min(1).max(512), pluginMcpOptionsSchema)
    .refine(value => Object.keys(value).length <= 64, 'Too many Plugin MCP services').optional(),
}).strict();
export type PluginSpec = z.output<typeof pluginSpecSchema>;
export const extensionSpecSchema = z.object({
  kind: z.literal('extension'), pluginId: z.string().min(1).max(128), version: z.string().min(1).max(128),
  configuration: jsonSchema.default({}),
  contributions: z.array(z.object({ use: z.string().min(1).max(512), options: jsonSchema.default({}) }).strict()).max(128)
    .refine(items => new Set(items.map(item => item.use)).size === items.length, 'Extension contribution references must be unique'),
}).strict();
export type ExtensionSpec = z.output<typeof extensionSpecSchema>;
export const toolPresentationSchema = z.object({
  title: z.string().min(1).max(160), description: z.string().max(2048).optional(), warning: z.string().max(2048).optional(),
}).strict();
export type ToolPresentation = z.output<typeof toolPresentationSchema>;
export const toolDescriptorSchema = z.object({
  name: nameSchema, inputSchema: jsonSchema.refine(value => JSON.stringify(value).length <= 32_000, 'Tool presentation schema is too large'),
  sideEffects: z.enum(['none', 'read', 'write', 'destructive']), presentation: toolPresentationSchema.optional(),
}).strict();
export type ToolDescriptor = z.output<typeof toolDescriptorSchema>;
export const runToolDescriptorSchema = toolDescriptorSchema.extend({ pluginId: z.string(), version: z.string(), use: z.string() });
export type RunToolDescriptor = z.output<typeof runToolDescriptorSchema>;
export const extensionCatalogEntrySchema = z.object({
  pluginId: z.string(), version: z.string(), name: z.string(), description: z.string().optional(),
  connectionRequirement: z.object({ kind: nameSchema, configurationSchema: jsonSchema, secretSchema: jsonSchema }).strict().optional(),
  contributions: z.array(z.object({ use: z.string(), type: z.string(), description: z.string().optional(), sideEffects: z.enum(['none', 'read', 'write', 'destructive']).optional(), tool: toolDescriptorSchema.optional(), schema: jsonSchema.optional(), defaultOptions: jsonSchema.optional() }).strict()),
}).strict();
export const extensionCatalogSchema: z.ZodType<{ items: z.infer<typeof extensionCatalogEntrySchema>[] }> =
  z.object({ items: z.array(extensionCatalogEntrySchema) }).strict().meta({ id: 'ExtensionCatalog' });
// Directory is Cortx's native contract, validated again by its browser host; no parallel UI manifest protocol.
export const extensionHostSchema = z.object({ id: z.uuid(), basePath: z.string().max(2048), directory: jsonSchema }).strict().meta({ id: 'ExtensionHost' });
export const extensionCommandSchema = z.object({ reference: z.string().min(1).max(512), generation: z.number().int().positive(), args: z.string().max(8192).default('') }).strict();
export const extensionConfigureSchema = z.object({ type: z.literal('plugin.configure'), pluginId: z.string().min(1).max(128), configuration: jsonSchema }).strict();
export const pluginInspectionSchema = z.object({
  name: z.string(), version: z.string().optional(), description: z.string().optional(), format: z.enum(['portable', 'codex', 'claude']),
  resources: z.array(z.object({ id: z.string(), name: z.string(), kind: z.enum(['skill', 'command', 'agent', 'hook', 'mcp']), path: z.string(), selectable: z.boolean(), requiresTrust: z.boolean() }).strict()),
  diagnostics: z.array(z.object({ code: z.string(), path: z.string(), field: z.string().optional(), message: z.string() }).strict()),
}).strict();
export const resourceSpecSchema = z.discriminatedUnion('kind', [httpToolSpecSchema, openApiToolsSpecSchema, mcpToolsSpecSchema, pluginSpecSchema, extensionSpecSchema]).meta({ id: 'ResourceSpec' });
export type ResourceSpec = z.output<typeof resourceSpecSchema>;
export const createResourceSchema = z.object({ name: nameSchema, description: z.string().max(2048).default(''), spec: resourceSpecSchema }).strict();
export const updateResourceSchema = z.object({ name: nameSchema.optional(), description: z.string().max(2048).optional(), spec: resourceSpecSchema.optional(), enabled: z.boolean().optional() })
  .strict().refine(value => Object.keys(value).length > 0);
export const resourceSchema = createResourceSchema.extend({ id: z.string(), ownerId: z.string(), visibility: z.enum(['private', 'public']),
  publishedRevision: z.number().int().nonnegative(), enabled: z.boolean(), canManage: z.boolean(), createdAt: z.number(), updatedAt: z.number() }).meta({ id: 'Resource' });
export type Resource = z.output<typeof resourceSchema>;
export const resourceRevisionSchema = z.object({ resourceId: z.string(), revision: z.number().int().positive(), name: nameSchema, description: z.string(), spec: resourceSpecSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/), revoked: z.boolean(), createdAt: z.number() }).strict().meta({ id: 'ResourceRevision' });
export type ResourceRevision = z.output<typeof resourceRevisionSchema>;
export const secretHeadersSchema = z.record(z.string().regex(/^(authorization|api-key|x-[a-z0-9-]+)$/i),
  z.string().min(1).max(4096).refine(value => !/[\r\n\0]/.test(value)))
  .refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 16 && JSON.stringify(value).length <= 12_000
    && new Set(Object.keys(value).map(key => key.toLowerCase())).size === Object.keys(value).length, 'Invalid or too many credential headers').meta({ writeOnly: true });
export const connectionFieldsSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/), z.string().max(64_000))
  .refine(value => Object.keys(value).length <= 64 && JSON.stringify(value).length <= 128_000, 'Too many or oversized configuration fields');
const connectionSecretsSchema = connectionFieldsSchema.refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 16_384, 'Total secret bytes exceed the encrypted storage limit').meta({writeOnly:true});
export const createToolConnectionSchema = z.object({ name: nameSchema, origin: z.url().max(2048), kind: nameSchema.optional(),
  configuration: connectionFieldsSchema.optional(), secrets: connectionSecretsSchema.optional(), headers: secretHeadersSchema.optional() }).strict();
export const updateToolConnectionSchema = z.object({ name: nameSchema.optional(), headers: secretHeadersSchema.optional(), configuration: connectionFieldsSchema.optional(),
  secrets: connectionSecretsSchema.optional(), enabled: z.boolean().optional() })
  .strict().refine(value => Object.keys(value).length > 0);
export const toolConnectionSchema = createToolConnectionSchema.omit({ headers: true, secrets: true }).extend({ id: z.string(), ownerId: z.string(), revision: z.number().int().positive(),
  enabled: z.boolean(), createdAt: z.number(), updatedAt: z.number() }).meta({ id: 'ToolConnection' });
export type ToolConnection = z.output<typeof toolConnectionSchema>;
export const createEnvironmentSchema = z.object({ name: nameSchema, notes: z.string().max(32_000).default(''), configuration: connectionFieldsSchema.default({}), connections: resourceBindingsSchema.default({}) }).strict();
export const updateEnvironmentSchema = z.object({ name: nameSchema.optional(), notes: z.string().max(32_000).optional(), configuration: connectionFieldsSchema.optional(), connections: resourceBindingsSchema.optional(), enabled: z.boolean().optional() }).strict().refine(value => Object.keys(value).length > 0);
export const environmentSchema = createEnvironmentSchema.extend({ id: z.string(), ownerId: z.string(), revision: z.number().int().positive(), enabled: z.boolean(), createdAt: z.number(), updatedAt: z.number() }).strict().meta({ id: 'Environment' });
export type Environment = z.output<typeof environmentSchema>;
export const environmentReferenceSchema = z.object({ id: z.string(), revision: z.number().int().positive() }).strict();
export const connectionRequirementSchema = z.object({ kind: nameSchema, configurationSchema: jsonSchema, secretSchema: jsonSchema }).strict();
export const effectiveResourceSchema = resourceReferenceSchema.extend({ bindingId: z.string().optional(), bindingRevision: z.number().int().positive().optional(),
  bindings: z.record(z.string().min(1).max(512), z.object({ id: z.string(), revision: z.number().int().positive() }).strict()).optional(), configuration: jsonSchema.optional() });
export type EffectiveResource = z.output<typeof effectiveResourceSchema>;
export const agentDefinitionSchema = z.object({
  instructions: z.string().min(1).max(64_000),
  inputSchema: jsonSchema.default({ type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'], additionalProperties: false }),
  outputSchema: jsonSchema.optional(),
  capabilities: z.array(z.enum(['tools', 'structured-output', 'vision'])).max(3).default([]),
  resources: z.array(resourceReferenceSchema).max(128).default([]).refine(value => new Set(value.map(ref => ref.id)).size === value.length, 'Resource references must be unique'),
  subAgents: z.object({ maxCalls: z.number().int().min(1).max(8).default(4), maxConcurrent: z.number().int().min(1).max(4).default(2) })
    .strict().refine(value => value.maxConcurrent <= value.maxCalls, 'Sub-agent concurrency cannot exceed the total call limit').optional(),
}).strict().meta({ id: 'AgentDefinition' });
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;
export const createAgentSchema = z.object({ name: nameSchema, description: z.string().max(2048).default(''), definition: agentDefinitionSchema }).strict();
export const updateAgentSchema = z.object({ name: nameSchema.optional(), description: z.string().max(2048).optional(), definition: agentDefinitionSchema.optional(), archived: z.boolean().optional() })
  .strict().refine(value => Object.keys(value).length > 0);
export const agentSchema = createAgentSchema.extend({ id: z.string(), ownerId: z.string(), visibility: z.enum(['private', 'public']), archived: z.boolean(), allowedActions: z.array(agentActionSchema), publishedRevision: z.number().int(), createdAt: z.number(), updatedAt: z.number() }).meta({ id: 'Agent' });
export type Agent = z.infer<typeof agentSchema>;
export const agentRevisionSchema = z.object({ agentId: z.string(), revision: z.number().int(), name: nameSchema, description: z.string(), definition: agentDefinitionSchema, createdAt: z.number() }).strict().meta({ id: 'AgentRevision' });
export type AgentRevision = z.infer<typeof agentRevisionSchema>;
export const publishAgentSchema = z.object({ visibility: z.enum(['private', 'public']).default('private') }).strict();
export const grantSchema = z.object({ userId: z.string().min(1).max(128).optional(), username: usernameSchema.optional(), actions: z.array(agentActionSchema).max(6) })
  .strict().refine(value => !!value.userId !== !!value.username, 'Specify exactly one of userId or username');
export const grantEntrySchema = z.object({ userId: z.string(), username: z.string(), actions: z.array(agentActionSchema) }).strict();
export const revisionSummarySchema = agentRevisionSchema.omit({ definition: true });
export const pageSchema = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), nextCursor: z.string().optional() }).strict();
export const agentListSchema = pageSchema(agentSchema);

export const connectionProtocolSchema = z.enum(['openai-chat', 'openai-responses', 'anthropic']);
export const capabilitySchema = z.enum(['tools', 'structured-output', 'vision']);
export const createConnectionSchema = z.object({
  name: nameSchema,
  protocol: connectionProtocolSchema,
  baseURL: z.url().max(2048),
  model: z.string().min(1).max(256),
  apiKey: z.string().min(1).max(4096).refine(value => !/[\r\n]/.test(value)).meta({ writeOnly: true }),
  capabilities: z.array(capabilitySchema).max(3).default([]),
}).strict();
export type CreateConnection = z.output<typeof createConnectionSchema>;
export const updateConnectionSchema = z.object({
  name: nameSchema.optional(), protocol: connectionProtocolSchema.optional(), baseURL: createConnectionSchema.shape.baseURL.optional(),
  model: createConnectionSchema.shape.model.optional(), apiKey: createConnectionSchema.shape.apiKey.optional(),
  capabilities: z.array(capabilitySchema).max(3).optional(), enabled: z.boolean().optional(),
}).strict().refine(value => Object.keys(value).length > 0);
export type UpdateConnection = z.output<typeof updateConnectionSchema>;
export const connectionSchema = createConnectionSchema.omit({ apiKey: true }).extend({
  protocol: z.union([connectionProtocolSchema, z.literal('synax')]), baseURL: z.union([createConnectionSchema.shape.baseURL, z.literal('')]),
  platformGroupRef: z.uuid().optional(),
  id: z.string(), ownerId: z.string(), credentialRevision: z.number().int().positive(), enabled: z.boolean(), createdAt: z.number(), updatedAt: z.number(),
}).meta({ id: 'Connection' });
export type Connection = z.output<typeof connectionSchema>;
export const failureNotificationSchema = z.object({ resource: z.object({ id: z.string().min(1).max(128), revision: z.number().int().positive() }).strict(), connectionId: z.string().min(1).max(128).optional() }).strict();
export type FailureNotification = z.output<typeof failureNotificationSchema>;
export const createInstanceSchema = z.object({ agentId: z.string().min(1), name: nameSchema, connectionId: z.string().min(1), revision: z.number().int().positive().optional(), isDefault: z.boolean().default(false), resourceBindings: resourceBindingsSchema.optional(), extensionConfigurations: extensionConfigurationsSchema.optional(), failureNotification: failureNotificationSchema.nullable().optional(), environmentId: z.string().min(1).max(128).nullable().optional() }).strict();
export type CreateInstance = z.output<typeof createInstanceSchema>;
export const updateInstanceSchema = z.object({ name: nameSchema.optional(), connectionId: z.string().min(1).optional(), revision: z.number().int().positive().optional(), isDefault: z.boolean().optional(), archived: z.boolean().optional(), resourceBindings: resourceBindingsSchema.optional(), extensionConfigurations: extensionConfigurationsSchema.optional(), failureNotification: failureNotificationSchema.nullable().optional(), environmentId: z.string().min(1).max(128).nullable().optional() })
  .strict().refine(value => Object.keys(value).length > 0);
export type UpdateInstance = z.output<typeof updateInstanceSchema>;
export const instanceSchema = createInstanceSchema.omit({ revision: true }).extend({ id: z.string(), ownerId: z.string(), revision: z.number().int().positive(), archived: z.boolean(), createdAt: z.number() }).meta({ id: 'Instance' });
export type Instance = z.output<typeof instanceSchema>;

export const jsonValueSchema = z.unknown().refine(isBoundedJson, 'Must be JSON within the size and depth limits');
export const decisionPolicySchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false) }).strict(),
  z.object({ enabled: z.literal(true), id: z.string(), provider: z.string(), endpoint: z.url(), model: z.string(),
    dataNotice: z.string(), costNotice: z.string(), timeoutMs: z.number().int().positive(), minimumConfidence: z.number().min(0).max(1) }).strict(),
]).meta({ id: 'DecisionPolicy' });
const decisionContext = {
  context: z.string().trim().min(1).max(8192).describe('Only this explicit context and redacted descriptions of candidates the caller may view are sent to the decision service; input, history and tool results are not sent automatically'),
  consent: z.object({ policyId: z.string().min(1).max(128), dataSharing: z.literal(true), cost: z.literal(true) }).strict(),
};
export const decisionSelectionSchema = z.object({
  ...decisionContext,
  instanceIds: z.array(z.string().min(1).max(128)).min(1).max(32).refine(ids => new Set(ids).size === ids.length, 'Candidate instances must be unique'),
  fallbackInstanceId: z.string().min(1).max(128).optional(),
}).strict().refine(value => !value.fallbackInstanceId || value.instanceIds.includes(value.fallbackInstanceId), 'Fallback instance must be among the explicit candidates');
export const decisionGuidanceSchema = z.object({
  ...decisionContext,
  maxTools: z.number().int().min(1).max(8).optional(),
  maxSkills: z.number().int().min(1).max(8).optional(),
  advice: z.boolean().default(false),
  fallback: z.enum(['original', 'fail']).describe('When unavailable, explicitly choose to retain the original authorized set or fail this run; tools are never approved automatically'),
}).strict().refine(value => value.maxTools !== undefined || value.maxSkills !== undefined || value.advice, 'Enable at least one decision aid');
export type DecisionGuidance = z.output<typeof decisionGuidanceSchema>;
export const decisionReasonSchema = z.enum(['disabled', 'timeout', 'cancelled', 'low_confidence', 'invalid_result', 'provider_error']);
export const decisionTraceSchema = z.object({
  policyId: z.string(), provider: z.string(), endpoint: z.url(), model: z.string(),
  candidateInstanceIds: z.array(z.string()), selectedInstanceId: z.string(), outcome: z.enum(['selected', 'fallback']),
  reason: decisionReasonSchema.optional(), confidence: z.number().min(0).max(1).optional(), durationMs: z.number().int().nonnegative(),
  usage: z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative() }).strict().optional(),
}).strict().meta({ id: 'DecisionTrace' });
export type DecisionTrace = z.output<typeof decisionTraceSchema>;
export const approvalModeSchema = z.enum(['deny', 'interactive']);
export const runInteractionSchema = z.object({
  requestId: z.string().min(1).max(128), kind: z.enum(['approval', 'question']), prompt: z.string().max(4096),
  context: z.object({ toolName: z.string().max(256).optional(), sideEffects: z.string().max(64).optional(), inputPreview: z.string().max(2048).optional(), artifactCallId: z.string().min(1).max(512).optional() }).strict().optional(),
  allowedResponses: z.array(z.string().max(256)).max(32).optional(), createdAt: z.number(), expiresAt: z.number(),
}).strict().meta({ id: 'RunInteraction' });
export type RunInteraction = z.output<typeof runInteractionSchema>;
export const answerRunInteractionSchema = z.object({ requestId: z.string().min(1).max(128), response: z.string().min(1).max(4096) }).strict();
export const externalIdSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9._:@-]+$/);
const externalFields = { externalUserId: externalIdSchema.optional(), externalSessionId: externalIdSchema.optional() };
const originFields = { applicationId: z.string().uuid().optional(), ...externalFields };
export const applicationInputSchema = z.object({
  name: z.string().trim().min(1).max(80), description: z.string().max(500).optional(),
  instanceIds: z.array(z.string().uuid()).min(1).max(100),
}).strict();
export const applicationSchema = applicationInputSchema.extend({
  enabled:z.boolean(), id: z.string().uuid(), createdAt: z.number(), description: z.string(),
}).meta({ id: 'Application' });
export type Application = z.output<typeof applicationSchema>;
export const createRunSchema = z.object({
  agent: z.string().min(1).max(256).optional(), instanceId: z.string().min(1).max(128).optional(),
  ...externalFields,
  selection: decisionSelectionSchema.optional(),
  guidance: decisionGuidanceSchema.optional(),
  sessionId: z.string().min(1).max(128).optional(), input: jsonValueSchema,
  approvalMode: approvalModeSchema.default('deny'),
  maxTotalTokens: z.number().int().min(256).max(32_000).default(8192),
  timeoutMs: z.number().int().min(100).max(600_000).default(120_000),
  waitMs: z.number().int().min(0).max(30_000).default(0),
}).strict().refine(value => [value.agent, value.instanceId, value.selection].filter(Boolean).length === 1, 'Specify exactly one of agent, instanceId or selection')
  .refine(value => !value.externalSessionId || (value.externalUserId && !value.sessionId), 'An external session requires a user and cannot be combined with an internal session')
  .refine(value => !value.selection || !value.sessionId, 'Automatic selection is only for new sessions; use the returned instanceId subsequently');
export type CreateRun = z.output<typeof createRunSchema>;
export const runStatusSchema = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted']);
export const runSchema = z.object({
  ...originFields, source: z.enum(['personal', 'api', 'channel', 'application']).optional(),
  id: z.string(), instanceId: z.string(), sessionId: z.string(), agentId: z.string(), revision: z.number().int(),
  connectionId: z.string(), credentialRevision: z.number().int(), model: z.string(), status: runStatusSchema,
  input: jsonValueSchema, output: jsonValueSchema.optional(), text: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
  usage: z.object({ inputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER / 2), outputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER / 2), estimated: z.boolean().optional() }).strict().optional(),
  decision: decisionTraceSchema.optional(),
  resources: z.array(effectiveResourceSchema).max(128).optional(),
  toolDescriptors: z.array(runToolDescriptorSchema).max(128).refine(value => JSON.stringify(value).length <= 128_000, 'Run tool presentation snapshot is too large').optional(),
  environment: environmentReferenceSchema.optional(),
  failureNotification: z.object({ resource: effectiveResourceSchema, status: z.enum(['pending', 'sending', 'sent', 'skipped', 'uncertain']), errorCode: z.string().optional() }).strict().optional(),
  approvalMode: approvalModeSchema.default('deny'), interaction: runInteractionSchema.optional(),
  createdAt: z.number(), completedAt: z.number().optional(),
}).strict().meta({ id: 'Run' });
export type Run = z.output<typeof runSchema>;
export const runEventSchema = z.object({ sequence: z.number().int(), runId: z.string(), type: z.string(), data: jsonValueSchema, timestamp: z.number() }).strict();
export type RunEvent = z.output<typeof runEventSchema>;

export const pageQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().max(512).optional() });
export const managementPageQuerySchema = pageQuerySchema.extend({ includeArchived: z.enum(['true', 'false']).default('false').transform(value => value === 'true') });
export const sessionSchema = z.object({ ...originFields, archived: z.boolean().optional(), id: z.string(), instanceId: z.string(), createdAt: z.number(), interrupted: z.boolean() }).strict().meta({ id: 'Session' });
export type Session = z.output<typeof sessionSchema>;
export const activityQuerySchema = pageQuerySchema.extend({
  view: z.enum(['personal','application']).optional(), applicationId: z.string().uuid().optional(),
  instanceId: z.string().max(128).optional(), agentId: z.string().max(128).optional(),
  q: z.string().max(128).optional(), archived: z.enum(['true','false']).optional(),
  state: z.enum(['pending','running','failed','completed']).optional(),
});
export const activitySchema = sessionSchema.extend({
  runId: z.string(), status: runStatusSchema, instanceName: z.string(), agentId: z.string(),
  title: z.string(), updatedAt: z.number(), applicationName: z.string().optional(),
  pending: z.enum(['approval','question']).optional(), expiresAt: z.number().optional(),
}).meta({ id: 'SessionActivity' });
export type SessionActivity = z.output<typeof activitySchema>;
export const apiTokenScopeSchema = z.enum(['agents:read', 'runs:read', 'runs:write']);
export const createApiTokenSchema = z.object({ applicationId: z.string().uuid().optional(), name: nameSchema, agentIds: z.array(z.string().min(1).max(128)).min(1).max(100),
  scopes: z.array(apiTokenScopeSchema).min(1).max(3), expiresInDays: z.number().int().min(1).max(365).default(30) }).strict();
export const apiTokenSchema = createApiTokenSchema.omit({ expiresInDays: true }).extend({ id: z.string(), createdAt: z.number(), expiresAt: z.number(), revoked: z.boolean() }).meta({ id: 'ApplicationToken' });
export type ApiToken = z.output<typeof apiTokenSchema>;

const channelSecretSchema = z.string().min(32).max(4096).refine(value => !/[\r\n]/.test(value)).meta({ writeOnly: true });
const externalIdentitySchema = z.string().min(1).max(256).refine(value => !/[\x00-\x1f\x7f]/.test(value));
export const slackConfigurationSchema = z.object({
  teamId: z.string().regex(/^T[A-Z0-9]{5,32}$/), botUserId: z.string().regex(/^[UW][A-Z0-9]{5,32}$/),
  botToken: z.string().min(20).max(4096).refine(value => !/[\s\x00-\x1f\x7f]/.test(value)).meta({ writeOnly: true }),
}).strict();
export const giteaConfigurationSchema = z.object({
  origin: z.url().max(2048), repositoryId: z.number().int().positive(),
  repository: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/),
  events: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).min(1).max(32).refine(values => new Set(values).size === values.length),
  actions: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).min(1).max(32).optional(),
}).strict();
export const bindGiteaSchema = z.object({ instanceId: z.string().min(1).max(128), connectionId: z.string().min(1).max(128) }).strict();
export const createChannelSchema = z.object({ name: nameSchema, signingSecret: channelSecretSchema,
  adapter: z.enum(['generic', 'slack', 'gitea']).default('generic'), slack: slackConfigurationSchema.optional(), gitea: giteaConfigurationSchema.optional(),
}).strict().refine(value => (value.adapter === 'slack') === !!value.slack && (value.adapter === 'gitea') === !!value.gitea, 'Channel type must match and only its corresponding configuration may be supplied');
export const updateChannelSchema = z.object({ name: nameSchema.optional(), signingSecret: channelSecretSchema.optional(), enabled: z.boolean().optional(),
  slackBotToken: slackConfigurationSchema.shape.botToken.optional(), })
  .strict().refine(value => Object.keys(value).length > 0);
export const channelSchema = z.object({ name: nameSchema,
  id: z.string(), ownerId: z.string(), adapter: z.enum(['generic', 'slack', 'gitea']), enabled: z.boolean(), createdAt: z.number(),
  slack: slackConfigurationSchema.omit({ botToken: true }).optional(),
  gitea: giteaConfigurationSchema.optional(),
}).strict().meta({ id: 'Channel' });
export type Channel = z.output<typeof channelSchema>;
export const createChannelPairingSchema = z.object({ channelId: z.string().min(1).max(128), instanceId: z.string().min(1).max(128) }).strict();
export const channelPairingSchema = z.object({ code: z.string().describe('One-time pairing code returned only once; do not log it'), expiresAt: z.number() }).strict();
export const channelDeliverySchema = z.object({ status: z.enum(['pending', 'sending', 'sent', 'failed', 'skipped', 'uncertain']),
  errorCode: z.string().optional(), createdAt: z.number() }).strict();
export const channelBindingSchema = z.object({ id: z.string(), channelId: z.string(), instanceId: z.string(), actor: externalIdentitySchema,
  conversation: externalIdentitySchema, sessionId: z.string().optional(), revoked: z.boolean(), createdAt: z.number(), expiresAt: z.number(),
  delivery: channelDeliverySchema.optional(), }).strict().meta({ id: 'ChannelBinding' });
export type ChannelBinding = z.output<typeof channelBindingSchema>;
const channelEventIdentity = { id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/), actor: externalIdentitySchema, conversation: externalIdentitySchema };
export const channelEventSchema = z.discriminatedUnion('type', [
  z.object({ ...channelEventIdentity, type: z.literal('message'), input: jsonValueSchema }).strict(),
  z.object({ ...channelEventIdentity, type: z.literal('pair'), code: z.string().regex(/^gp_[A-Za-z0-9_-]{43}$/) }).strict(),
  z.object({ ...channelEventIdentity, type: z.literal('reset') }).strict(),
]);
export type ChannelEvent = z.output<typeof channelEventSchema>;
export const channelReceiptSchema = z.object({ disposition: z.enum(['paired', 'accepted', 'reset']), runId: z.string().optional(), sessionId: z.string().optional() }).strict();
export type ChannelReceipt = z.output<typeof channelReceiptSchema>;
