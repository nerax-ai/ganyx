import { nameSchema, type OpenApiToolsSpec, type HttpToolSpec } from '@ganyx/contracts';
import type { HttpOperation, HttpRequestMapping } from './http-tools';
import { ApiError } from './errors';
import { compileSchema } from './validation';

type JsonObject = Record<string, unknown>;
const unsupported = () => new ApiError('unsupported_openapi', 422, 'Unsupported OpenAPI operation, parameter, credential or reference; see the compatibility documentation');
const object = (value: unknown): JsonObject => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unsupported();
  return value as JsonObject;
};

/** A bounded compiler, not another executor: selected OpenAPI operations become the existing HTTP tools. */
export function compileOpenApiTools(spec: OpenApiToolsSpec): HttpOperation[] {
  const document = spec.document;
  if (typeof document.openapi !== 'string' || !/^3\.(0|1)\.\d+$/.test(document.openapi)) throw unsupported();
  let nodes = 0;
  const dereference = (value: unknown, parents = new Set<string>()): unknown => {
    if (++nodes > 10_000) throw unsupported();
    if (Array.isArray(value)) return value.map(item => dereference(item, parents));
    if (!value || typeof value !== 'object') return value;
    const item = object(value);
    if ('$ref' in item) {
      const reference = item.$ref;
      if (typeof reference !== 'string' || !reference.startsWith('#/components/') || parents.has(reference) || Object.keys(item).length !== 1) throw unsupported();
      let target: unknown = document;
      for (const part of reference.slice(2).split('/')) {
        const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
        const current = object(target);
        if (!Object.hasOwn(current, key)) throw unsupported();
        target = current[key];
      }
      return dereference(target, new Set([...parents, reference]));
    }
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, dereference(child, parents)]));
  };
  const paths = object(document.paths), found = new Map<string, { path: string; method: string; item: JsonObject; operation: JsonObject }>();
  for (const [path, raw] of Object.entries(paths)) {
    const item = object(raw);
    for (const [method, entry] of Object.entries(item)) {
      if (!['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'].includes(method)) continue;
      const operation = object(entry);
      if (typeof operation.operationId !== 'string') continue;
      if (found.has(operation.operationId)) throw unsupported();
      found.set(operation.operationId, { path, method, item, operation });
    }
  }
  const names = new Set<string>();
  return spec.operations.map(selection => {
    const match = found.get(selection.operationId);
    if (!match || !['get', 'post', 'put', 'patch', 'delete'].includes(match.method)) throw unsupported();
    const { path, method, item, operation } = match;
    if (!/^\/[A-Za-z0-9/_.{}-]*$/.test(path) || path.split('/').some(part => part === '.' || part === '..') || '$ref' in item || operation.callbacks) throw unsupported();
    const suffix = selection.operationId.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    const name = nameSchema.parse(selection.name ?? `${spec.name}_${suffix}`);
    if (names.has(name)) throw new ApiError('duplicate_tool_name', 422, 'Duplicate OpenAPI tool name');
    names.add(name);
    const parameters = new Map<string, JsonObject>();
    for (const source of [item.parameters, operation.parameters]) {
      if (source === undefined) continue;
      if (!Array.isArray(source) || source.length > 128) throw unsupported();
      const seen = new Set<string>();
      for (const raw of source) {
        const parameter = object(dereference(raw)), key = `${parameter.in}:${parameter.name}`;
        if (seen.has(key)) throw unsupported();
        seen.add(key); parameters.set(key, parameter);
      }
    }
    const groups: Record<string, JsonObject> = {}, requiredGroups: string[] = [], pathParameters: string[] = [];
    for (const location of ['path', 'query']) {
      const properties: JsonObject = Object.create(null), required: string[] = [];
      for (const parameter of parameters.values()) {
        if (!['path', 'query'].includes(String(parameter.in))) throw unsupported();
        if (parameter.in !== location) continue;
        if (typeof parameter.name !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(parameter.name) || parameter.content || parameter.allowReserved || parameter.allowEmptyValue) throw unsupported();
        if (parameter.style !== undefined && parameter.style !== (location === 'path' ? 'simple' : 'form')) throw unsupported();
        const schema = object(parameter.schema);
        if (!['string', 'number', 'integer', 'boolean', ...(location === 'query' ? ['array'] : [])].includes(String(schema.type))) throw unsupported();
        if (schema.type === 'array' && (!['string', 'number', 'integer', 'boolean'].includes(String(object(schema.items).type)) || parameter.explode === false)) throw unsupported();
        if (location === 'path' && parameter.required !== true) throw unsupported();
        properties[parameter.name] = schema;
        if (parameter.required === true) required.push(parameter.name);
        if (location === 'path') pathParameters.push(parameter.name);
      }
      if (Object.keys(properties).length) {
        groups[location] = { type: 'object', properties, required, additionalProperties: false };
        if (required.length) requiredGroups.push(location);
      }
    }
    const placeholders = [...path.matchAll(/\{([A-Za-z0-9_-]+)\}/g)].map(match => match[1]!);
    if (path.replace(/\{[A-Za-z0-9_-]+\}/g, '').match(/[{}]/) || new Set(placeholders).size !== pathParameters.length || placeholders.some(name => !pathParameters.includes(name))) throw unsupported();
    if (operation.requestBody !== undefined) {
      if (method === 'get') throw unsupported();
      const body = object(dereference(operation.requestBody)), content = object(body.content);
      if (Object.keys(content).length !== 1 || !content['application/json']) throw unsupported();
      groups.body = object(object(content['application/json']).schema);
      if (body.required === true) requiredGroups.push('body');
    }
    const responses: HttpRequestMapping['responses'] = {};
    for (const [status, raw] of Object.entries(object(operation.responses))) {
      if (!/^2(?:\d\d|XX)$/.test(status)) continue;
      const response = object(dereference(raw));
      if (response.content === undefined) { responses[status] = { format: 'empty' }; continue; }
      const content = object(response.content);
      if (Object.keys(content).length !== 1) throw unsupported();
      const format = content['application/json'] ? 'json' : content['text/plain'] ? 'text' : undefined;
      if (!format) throw unsupported();
      const media = object(content[format === 'json' ? 'application/json' : 'text/plain']);
      const schema = media.schema === undefined ? undefined : object(media.schema);
      if (schema) compileSchema(schema);
      responses[status] = { format, ...(schema ? { schema } : {}) };
    }
    if (!Object.keys(responses).length) throw unsupported();
    const security = operation.security ?? document.security ?? [];
    if (!Array.isArray(security) || security.length > 16) throw unsupported();
    let credentialRequired = spec.credentialRequired;
    for (const alternative of security) for (const key of Object.keys(object(alternative))) {
      const scheme = object(object(object(document.components).securitySchemes)[key]);
      if (!(scheme.type === 'http' && ['bearer', 'basic'].includes(String(scheme.scheme).toLowerCase())) &&
          !(scheme.type === 'apiKey' && scheme.in === 'header' && typeof scheme.name === 'string' && /^(authorization|api-key|x-[a-z0-9-]+)$/i.test(scheme.name))) throw unsupported();
      credentialRequired = true;
    }
    const inputSchema = { type: 'object', properties: groups, required: requiredGroups, additionalProperties: false };
    compileSchema(inputSchema);
    const description = operation.description ?? operation.summary ?? spec.description;
    if (typeof description !== 'string') throw unsupported();
    const http: HttpToolSpec = { kind: 'http', name, description: description.slice(0, 2048), baseURL: spec.baseURL, path: path.slice(1), method: method.toUpperCase() as HttpToolSpec['method'],
      inputSchema, credentialRequired, sideEffects: method === 'get' ? 'read' : method === 'delete' ? 'destructive' : 'write',
      response: 'json', timeoutMs: spec.timeoutMs, maxResponseBytes: spec.maxResponseBytes };
    return { spec: http, request: { pathParameters, responses } };
  });
}
