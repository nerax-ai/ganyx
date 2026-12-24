import { ApiError } from '../errors';
import type { ToolName } from './kubernetes-contracts';

type Request = (path: string, method?: 'GET' | 'PATCH' | 'DELETE', body?: unknown) => Promise<unknown>;
type ObjectState = { metadata?: { resourceVersion?: string }; spec?: { template?: { metadata?: { annotations?: Record<string, string> }; spec?: { containers?: { name: string }[] } } } };

/** Fixed operations only. JSON Patch test and DeleteOptions bind the approved object version atomically. */
export async function writeKubernetes(name: ToolName, input: Record<string, unknown>, namespace: () => string, request: Request) {
  const resource = name === 'k8s_pause' ? 'deployments' : input.resource;
  const path = name === 'k8s_cordon' ? `/api/v1/nodes/${input.name}`
    : name === 'k8s_delete_pod' ? `/api/v1${namespace()}/pods/${input.name}`
    : name === 'k8s_suspend_cronjob' ? `/apis/batch/v1${namespace()}/cronjobs/${input.name}`
    : `/apis/apps/v1${namespace()}/${resource}/${input.name}${name === 'k8s_scale' ? '/scale' : ''}`;
  if (name === 'k8s_delete_pod') return request(path, 'DELETE', {
    apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: input.uid, resourceVersion: input.resourceVersion },
    gracePeriodSeconds: input.gracePeriodSeconds ?? 30, propagationPolicy: 'Background',
  });
  const patch: { op: string; path: string; value: unknown }[] = [{ op: 'test', path: '/metadata/resourceVersion', value: input.resourceVersion }];
  if (name === 'k8s_scale') patch.push({ op: 'add', path: '/spec/replicas', value: input.replicas });
  if (name === 'k8s_pause') patch.push({ op: 'add', path: '/spec/paused', value: input.paused });
  if (name === 'k8s_suspend_cronjob') patch.push({ op: 'add', path: '/spec/suspend', value: input.suspend });
  if (name === 'k8s_cordon') patch.push({ op: 'add', path: '/spec/unschedulable', value: input.unschedulable });
  if (name === 'k8s_restart' || name === 'k8s_set_image') {
    const current = await request(path) as ObjectState;
    if (current.metadata?.resourceVersion !== input.resourceVersion) throw new ApiError('kubernetes_conflict', 409, 'Object changed; read it again and obtain approval');
    if (name === 'k8s_restart') {
      const annotations = current.spec?.template?.metadata?.annotations;
      const annotation = { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() };
      patch.push({ op: 'add', path: annotations ? '/spec/template/metadata/annotations/kubectl.kubernetes.io~1restartedAt'
        : current.spec?.template?.metadata ? '/spec/template/metadata/annotations' : '/spec/template/metadata',
        value: annotations ? annotation['kubectl.kubernetes.io/restartedAt'] : current.spec?.template?.metadata ? annotation : { annotations: annotation } });
    } else {
      const index = current.spec?.template?.spec?.containers?.findIndex(container => container.name === input.container) ?? -1;
      if (index < 0) throw new ApiError('kubernetes_container_missing', 422, 'Container does not exist');
      patch.push({ op: 'test', path: `/spec/template/spec/containers/${index}/name`, value: input.container },
        { op: 'replace', path: `/spec/template/spec/containers/${index}/image`, value: input.image });
    }
  }
  return request(path, 'PATCH', patch);
}
