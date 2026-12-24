import { fetch } from 'undici';
import type { Tool } from '@cortx/sdk';
import type { ResolvedResource } from './resources';
import { pinTarget, type NetworkPolicy } from './network';
import { compileSchema } from './validation';
import { createBoundRedactor } from './redaction';
import type { HttpToolSpec } from '@ganyx/contracts';

export interface HttpRequestMapping {
  pathParameters: string[];
  responses: Record<string, { format: 'json' | 'text' | 'empty'; schema?: Record<string, unknown> }>;
}
export interface HttpOperation { spec: HttpToolSpec; request?: HttpRequestMapping }
type HttpResource = Omit<ResolvedResource, 'spec'> & { spec: HttpToolSpec };

export function createHttpTool(resource: HttpResource, network: NetworkPolicy, authorize: () => void, mapping?: HttpRequestMapping): Tool {
  const spec = resource.spec, inputValidator = compileSchema(spec.inputSchema), outputValidator = spec.outputSchema ? compileSchema(spec.outputSchema) : undefined;
  const responseValidators = new Map(Object.entries(mapping?.responses ?? {}).filter(([, response]) => response.schema).map(([status, response]) => [status, compileSchema(response.schema!)]));
  const accept = mapping ? [...new Set(Object.values(mapping.responses).flatMap(response => response.format === 'empty' ? [] : [response.format === 'json' ? 'application/json' : 'text/plain']))].join(', ') || '*/*' : spec.response === 'json' ? 'application/json' : 'text/plain';
  const scrub = createBoundRedactor(Object.values(resource.binding?.headers ?? {}), 'tool');
  return { name: spec.name, description: spec.description, inputSchema: spec.inputSchema, sideEffects: spec.sideEffects,
    async execute(input, context) {
      let target: Awaited<ReturnType<typeof pinTarget>> | undefined;
      try {
        authorize();
        context.signal?.throwIfAborted();
        if (!inputValidator(input)) return { success: false, error: 'Tool input does not match inputSchema' };
        if (Buffer.byteLength(JSON.stringify(input)) > 128_000) return { success: false, error: 'Tool input exceeds the size limit' };
        const remaining = Math.min(spec.timeoutMs, (context.deadline ?? Infinity) - Date.now());
        if (remaining <= 0) return { success: false, error: 'Tool call timed out' };
        const signal = AbortSignal.any([AbortSignal.timeout(remaining), ...(context.signal ? [context.signal] : [])]);
        target = await pinTarget(spec.baseURL, network, undefined, signal);
        let path = spec.path;
        if (mapping) for (const name of mapping.pathParameters) {
          const value = String((input.path as Record<string, unknown>)[name]);
          if (value === '.' || value === '..' || /[%\\/\x00-\x1f\x7f]/.test(value)) return { success: false, error: 'Invalid tool path parameter' };
          const encoded = encodeURIComponent(value).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
          path = path.replaceAll(`{${name}}`, encoded);
        }
        const url = target.url(path);
        const query = mapping ? (input.query ?? {}) as Record<string, unknown> : spec.method === 'GET' ? input : {};
        for (const [key, value] of Object.entries(query)) {
          const values = Array.isArray(value) ? value : [value];
          if (values.some(item => item !== null && !['string', 'number', 'boolean'].includes(typeof item))) return { success: false, error: 'Query parameters accept only simple values or arrays of simple values' };
          for (const item of values) url.searchParams.append(key, String(item ?? ''));
        }
        if (url.href.length > 16_384) return { success: false, error: 'Tool URL exceeds the size limit' };
        authorize(); signal.throwIfAborted();
        const requestBody = mapping ? input.body : spec.method === 'GET' ? undefined : input;
        const response = await fetch(url, { method: spec.method, redirect: 'error', dispatcher: target.dispatcher, signal,
          headers: { accept, ...(requestBody !== undefined ? { 'content-type': 'application/json' } : {}), ...resource.binding?.headers },
          ...(requestBody !== undefined ? { body: JSON.stringify(requestBody) } : {}) });
        if (!response.ok) {
          await response.body?.cancel();
          return { success: false, error: `Tool request failed (HTTP ${response.status})` };
        }
        const responseStatus = mapping?.responses[String(response.status)] ? String(response.status) : '2XX';
        const declaredResponse = mapping?.responses[responseStatus];
        if (mapping && !declaredResponse) { await response.body?.cancel(); return { success: false, error: 'Tool returned an undeclared success status' }; }
        if (declaredResponse?.format === 'empty') { await response.body?.cancel(); signal.throwIfAborted(); authorize(); return { success: true, output: null }; }
        if (!response.body) return { success: false, error: 'Tool returned no response body' };
        const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
        let bytes = 0, body = '';
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > spec.maxResponseBytes) return { success: false, error: 'Tool response exceeds the size limit' };
            body += decoder.decode(part.value, { stream: true });
          }
          body += decoder.decode();
        } finally { await reader.cancel().catch(() => {}); }
        signal.throwIfAborted(); authorize();
        const output: unknown = (declaredResponse?.format ?? spec.response) === 'json' ? JSON.parse(body) : body;
        const validateOutput = responseValidators.get(responseStatus) ?? outputValidator;
        if (validateOutput && !validateOutput(output)) return { success: false, error: 'Tool result does not match outputSchema' };
        return { success: true, output: scrub(output) };
      } catch { return { success: false, error: 'Tool call failed: invalid input, destination, permission, response or deadline' }; }
      finally { await target?.close(); }
    },
  };
}
