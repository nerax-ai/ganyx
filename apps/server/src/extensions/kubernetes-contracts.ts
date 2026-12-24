import Ajv from 'ajv';

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
const ajv = new Ajv({strict: false, allErrors: false});
const dns = {type:'string', minLength:1, maxLength:253, pattern:'^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$'};
const namespace = {...dns, maxLength:63, pattern:'^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$'};
// Write arguments must fit Cortx's 800-character approval preview in full.
const writeTarget = { namespace, name: namespace, resourceVersion: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-zA-Z0-9_.-]+$' } };
const workloads = { type: 'string', enum: ['deployments', 'statefulsets', 'daemonsets'] };
export const object = (properties: Record<string, unknown>, required: string[] = []) => ({type:'object', properties, required, additionalProperties:false});
export const resources = Object.freeze({
  pods: ['/api/v1', true], services: ['/api/v1', true], endpoints: ['/api/v1', true],
  events: ['/api/v1', true], configmaps: ['/api/v1', true],
  persistentvolumeclaims: ['/api/v1', true], resourcequotas: ['/api/v1', true], limitranges: ['/api/v1', true],
  namespaces: ['/api/v1', false], nodes: ['/api/v1', false], persistentvolumes: ['/api/v1', false],
  deployments: ['/apis/apps/v1', true], replicasets: ['/apis/apps/v1', true],
  statefulsets: ['/apis/apps/v1', true], daemonsets: ['/apis/apps/v1', true],
  jobs: ['/apis/batch/v1', true], cronjobs: ['/apis/batch/v1', true],
  ingresses: ['/apis/networking.k8s.io/v1', true], networkpolicies: ['/apis/networking.k8s.io/v1', true],
  storageclasses: ['/apis/storage.k8s.io/v1', false],
  horizontalpodautoscalers: ['/apis/autoscaling/v2', true],
  poddisruptionbudgets: ['/apis/policy/v1', true],
  roles: ['/apis/rbac.authorization.k8s.io/v1', true], rolebindings: ['/apis/rbac.authorization.k8s.io/v1', true],
  clusterroles: ['/apis/rbac.authorization.k8s.io/v1', false], clusterrolebindings: ['/apis/rbac.authorization.k8s.io/v1', false],
} as const);
export const toolSchemas = Object.freeze({
  k8s_resources: object({
    resource: {type:'string', enum:Object.keys(resources)}, namespace, name:dns,
    labelSelector:{type:'string', maxLength:256, pattern:'^[a-zA-Z0-9_.\\/,=!?() -]*$'},
    limit:{type:'integer', minimum:1, maximum:100}, continue:{type:'string', maxLength:2048},
  }, ['resource']),
  k8s_logs: object({namespace, pod:dns, container:dns,
    tailLines:{type:'integer', minimum:1, maximum:500}, sinceSeconds:{type:'integer', minimum:1, maximum:86400}, previous:{type:'boolean'},
  }, ['namespace','pod']),
  k8s_metrics: object({resource:{type:'string', enum:['pods','nodes']}, namespace, name:dns}, ['resource']),
  k8s_version: object({}),
  k8s_events: object({ namespace, name: dns, limit: { type: 'integer', minimum: 1, maximum: 100 } }, ['namespace']),
  k8s_rollout_status: object({ resource: workloads, namespace, name: dns }, ['resource', 'namespace', 'name']),
  k8s_pod_health: object({ namespace, name: dns }, ['namespace', 'name']),
  k8s_scale: object({ ...writeTarget, resource: { type: 'string', enum: ['deployments', 'statefulsets', 'replicasets'] }, replicas: { type: 'integer', minimum: 0, maximum: 10000 } }, ['namespace', 'name', 'resourceVersion', 'resource', 'replicas']),
  k8s_restart: object({ ...writeTarget, resource: workloads }, ['namespace', 'name', 'resourceVersion', 'resource']),
  k8s_set_image: object({ ...writeTarget, resource: workloads, container: namespace, image: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$' } }, ['namespace', 'name', 'resourceVersion', 'resource', 'container', 'image']),
  k8s_pause: object({ ...writeTarget, paused: { type: 'boolean' } }, ['namespace', 'name', 'resourceVersion', 'paused']),
  k8s_suspend_cronjob: object({ ...writeTarget, suspend: { type: 'boolean' } }, ['namespace', 'name', 'resourceVersion', 'suspend']),
  k8s_delete_pod: object({ ...writeTarget, uid: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-zA-Z0-9-]+$' }, gracePeriodSeconds: { type: 'integer', minimum: 1, maximum: 60 } }, ['namespace', 'name', 'resourceVersion', 'uid']),
  k8s_cordon: object({ name: dns, resourceVersion: writeTarget.resourceVersion, unschedulable: { type: 'boolean' } }, ['name', 'resourceVersion', 'unschedulable']),
});
export type ToolName = keyof typeof toolSchemas;
export const toolEffects = {
  k8s_resources: 'read', k8s_logs: 'read', k8s_metrics: 'read', k8s_version: 'read',
  k8s_events: 'read', k8s_rollout_status: 'read', k8s_pod_health: 'read',
  k8s_scale: 'write', k8s_restart: 'write', k8s_set_image: 'write', k8s_pause: 'write',
  k8s_suspend_cronjob: 'write', k8s_delete_pod: 'destructive', k8s_cordon: 'write',
} as const satisfies Record<ToolName, 'read' | 'write' | 'destructive'>;
export const toolDescriptions: Record<ToolName, string> = {
  k8s_resources: 'List/get Kubernetes resources, including metadata.resourceVersion and UID. Explicit namespace required for namespaced resources. Secrets and configuration contents are filtered.',
  k8s_logs: 'Read bounded Pod logs from an authorized namespace. Logs may contain application data; credentials are filtered on a best-effort basis.',
  k8s_metrics: 'Read current Pod or Node CPU/memory metrics (requires metrics-server).',
  k8s_version: 'Read the caller-bound Kubernetes server version.',
  k8s_events: 'Read bounded namespace events, optionally filtering by involved object name.',
  k8s_rollout_status: 'Read workload generation, replica counts and conditions without waiting or modifying the workload.',
  k8s_pod_health: 'Read Pod phase, conditions, container readiness, restart counts and termination states.',
  k8s_scale: 'APPROVAL REQUIRED: set replicas on one Deployment, StatefulSet or ReplicaSet, including scale-to-zero. First read its current resourceVersion. Conflicts are not retried.',
  k8s_restart: 'APPROVAL REQUIRED: trigger a rolling restart of one Deployment, StatefulSet or DaemonSet using a restart annotation; strategy remains controlled by Kubernetes.',
  k8s_set_image: 'APPROVAL REQUIRED: replace one existing workload container image (not init containers). Requires the current resourceVersion; does not create containers.',
  k8s_pause: 'APPROVAL REQUIRED: pause or resume a Deployment rollout. paused=true pauses, false resumes.',
  k8s_suspend_cronjob: 'APPROVAL REQUIRED: suspend or resume future CronJob scheduling. Does not stop existing Jobs.',
  k8s_delete_pod: 'DESTRUCTIVE; APPROVAL REQUIRED: delete exactly one Pod using UID and resourceVersion preconditions. Controllers may recreate it. No force-delete; grace period defaults to 30 seconds.',
  k8s_cordon: 'APPROVAL REQUIRED: set Node unschedulable=true (cordon) or false (uncordon). Requires explicit node-management connection permission. Does not drain or evict Pods.',
};
export function validate(schema: Record<string, unknown>, value: unknown): void {
  if (!ajv.validate(schema, value)) throw new HttpError(400, `Invalid input: ${ajv.errors?.[0]?.instancePath || '/'} ${ajv.errors?.[0]?.message}`);
}
export function validateTool(name: string, input: unknown): asserts input is Record<string, unknown> {
  if (!Object.hasOwn(toolSchemas, name)) throw new HttpError(400, 'Unknown Kubernetes tool');
  validate(toolSchemas[name as ToolName], input);
  if (toolEffects[name as ToolName] !== 'read' && JSON.stringify(input).length > 760) throw new HttpError(400, 'Write parameters exceed the complete approval preview limit');
}
