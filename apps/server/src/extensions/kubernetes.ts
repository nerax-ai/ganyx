import { fetch } from 'undici';
import { defineConnectedTool } from '../connected-tools';
import { pinTarget, type NetworkPolicy } from '../network';
import { ApiError } from '../errors';
import { resources, toolSchemas, toolEffects, toolDescriptions, validateTool, type ToolName } from './kubernetes-contracts';
import { boundedOutput, readBounded, redactText } from './kubernetes-output';
import { writeKubernetes } from './kubernetes-write';
import { presentations, presentedInputSchema } from './kubernetes-presentation';

const connection = {
  kind: 'kubernetes',
  configurationSchema: { type: 'object', properties: {
    namespaces: { type: 'string', minLength: 1, maxLength: 1024, pattern: '^[a-z0-9-]+(,[a-z0-9-]+)*$' },
    ca: { type: 'string', maxLength: 64000 },
    access: { type: 'string', enum: ['read-only', 'read-write'], description: 'Read-only by default. read-write allows only individually approved write tools and remains subject to cluster RBAC.' },
    allowNodes: { type: 'string', enum: ['false', 'true'], description: 'Node writes are disabled by default; true allows approved cordon/uncordon without draining.' },
  }, required: ['namespaces'], additionalProperties: false },
  secretSchema: { type: 'object', properties: { token: { type: 'string', minLength: 1, maxLength: 16384, pattern: '^[^\\r\\n\\s]+$' } }, required: ['token'], additionalProperties: false },
};

/** Optional deployment Extension, never a hardcoded platform route or cluster registry. */
export function createKubernetesExtensions(network: NetworkPolicy = {}) {
  return (Object.keys(toolSchemas) as ToolName[]).map(name => defineConnectedTool({
    pluginId: `@ganyx-k8s/${name}`, version: '0.3.0', name, connection, sideEffects: toolEffects[name],
    description: toolDescriptions[name],
    inputSchema: presentedInputSchema(toolSchemas[name]), presentation: presentations[name],
    async execute(raw, ctx, bound) {
      validateTool(name, raw);
      const input = raw as Record<string, unknown>, namespaces = bound.configuration.namespaces!.split(',');
      const writing = toolEffects[name] !== 'read';
      if (writing && bound.configuration.access !== 'read-write') throw new ApiError('kubernetes_read_only', 403, 'Connection does not explicitly enable writes');
      if (name === 'k8s_cordon' && bound.configuration.allowNodes !== 'true') throw new ApiError('kubernetes_nodes_denied', 403, 'Connection does not explicitly enable node management');
      const namespace = () => {
        if (typeof input.namespace !== 'string' || !namespaces.includes(input.namespace)) throw new ApiError('namespace_denied', 403, 'An explicitly authorized namespace is required');
        return `/namespaces/${input.namespace}`;
      };
      const query = new URLSearchParams();
      let path = '';
      if (name === 'k8s_version') path = 'version';
      if (name === 'k8s_resources') {
        const [prefix, namespaced] = resources[input.resource as keyof typeof resources];
        if (!namespaced && input.namespace !== undefined) throw new ApiError('invalid_input', 422, 'Cluster resources cannot specify a namespace');
        path = `${prefix}${namespaced ? namespace() : ''}/${input.resource}${input.name ? `/${input.name}` : ''}`;
        if (input.name && (input.limit || input.continue || input.labelSelector)) throw new ApiError('invalid_input', 422, 'A single resource cannot use list parameters');
        if (!input.name) {
          query.set('limit', String(input.limit ?? 25));
          for (const key of ['continue', 'labelSelector']) if (input[key]) query.set(key, String(input[key]));
        }
      }
      if (name === 'k8s_logs') {
        path = `api/v1${namespace()}/pods/${input.pod}/log`;
        query.set('tailLines', String(input.tailLines ?? 100)); query.set('limitBytes', '32768'); query.set('timestamps', 'true');
        for (const key of ['container', 'sinceSeconds', 'previous']) if (input[key] !== undefined) query.set(key, String(input[key]));
      }
      if (name === 'k8s_metrics') {
        if (input.resource === 'nodes' && input.namespace !== undefined) throw new ApiError('invalid_input', 422, 'Node metrics cannot specify a namespace');
        path = `apis/metrics.k8s.io/v1beta1${input.resource === 'pods' ? namespace() : ''}/${input.resource}${input.name ? `/${input.name}` : ''}`;
      }
      if (name === 'k8s_events') {
        path = `api/v1${namespace()}/events`; query.set('limit', String(input.limit ?? 25));
        if (input.name) query.set('fieldSelector', `involvedObject.name=${input.name}`);
      }
      if (name === 'k8s_rollout_status') path = `apis/apps/v1${namespace()}/${input.resource}/${input.name}`;
      if (name === 'k8s_pod_health') path = `api/v1${namespace()}/pods/${input.name}`;
      // Validate the namespace before opening a transport, including all namespaced writes.
      if (writing && name !== 'k8s_cordon') namespace();
      const signal = AbortSignal.any([AbortSignal.timeout(8000), ...(ctx.signal ? [ctx.signal] : [])]);
      const target = await pinTarget(bound.origin, network, undefined, signal, bound.configuration.ca || undefined);
      try {
        const request = async (path: string, method: 'GET' | 'PATCH' | 'DELETE' = 'GET', body?: unknown): Promise<unknown> => {
          signal.throwIfAborted();
          const url = target.url(path); if (method === 'GET') url.search = query.toString();
          const response = await fetch(url, { method, headers: { authorization: `Bearer ${bound.secrets.token}`, accept: 'application/json',
            ...(body === undefined ? {} : { 'content-type': method === 'PATCH' ? 'application/json-patch+json' : 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', dispatcher: target.dispatcher, signal });
          if (!response.ok) { await response.body?.cancel(); throw new ApiError(response.status === 409 ? 'kubernetes_conflict' : 'kubernetes_request_failed', 422, `Kubernetes HTTP ${response.status}; not retried`); }
          const text = await readBounded(response as unknown as Response, 524288, signal);
          return name === 'k8s_logs' ? { logs: redactText(text).slice(0, 32768), limited: true } : text ? JSON.parse(text) : {};
        };
        const output = writing ? await writeKubernetes(name, input, namespace, request) : await request(path);
        if (name === 'k8s_pod_health' || name === 'k8s_rollout_status') {
          const value = output as { metadata?: unknown; status?: unknown; spec?: { replicas?: unknown } };
          return { success: true, output: boundedOutput({ metadata: value.metadata, status: value.status, ...(name === 'k8s_rollout_status' ? { desiredReplicas: value.spec?.replicas } : {}) }) };
        }
        return { success: true, output: boundedOutput(output) };
      } finally { await target.close(); }
    },
  }));
}
