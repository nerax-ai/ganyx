import type { ToolPresentation } from '@ganyx/contracts';
import type { ToolName } from './kubernetes-contracts';

// Operation semantics belong to this optional Extension, not to Ganyx's generic UI.
export const presentations: Record<ToolName, ToolPresentation> = {
  k8s_resources: { title: 'View cluster resources', description: 'List resources or view one object to obtain names, status, UID and version; Secrets and configuration bodies are not exported.' },
  k8s_logs: { title: 'View Pod logs', description: 'Read a limited number of logs from a specified Pod, optionally selecting a container and time range.', warning: 'Logs may contain business data; send them only to authorized models. Redaction is not a general guarantee against data leakage.' },
  k8s_metrics: { title: 'View resource usage', description: 'Query current Pod or node CPU and memory usage; the cluster must have metrics-server installed.' },
  k8s_version: { title: 'View cluster version', description: 'View the Kubernetes server version bound to the current user without modifying the cluster.' },
  k8s_events: { title: 'View namespace events', description: 'Read a limited number of recent namespace events, optionally filtered by involved object name.' },
  k8s_rollout_status: { title: 'View workload rollout status', description: 'Read the current generation, replica counts and status conditions without waiting for rollout completion or modifying resources.' },
  k8s_pod_health: { title: 'Check Pod health', description: 'View phase, readiness, container restart counts and termination reasons.' },
  k8s_scale: { title: 'Scale workload replicas', description: 'Set a workload desired replica count to the number in these arguments.', warning: 'Changes running capacity. Setting 0 stops all replicas of the workload and may interrupt service. Object version conflicts are not retried automatically.' },
  k8s_restart: { title: 'Restart workload', description: 'Update the Pod template restart annotation so Kubernetes recreates Pods using the existing strategy.', warning: 'Replaces Pods and may affect availability; does not change replica counts. Object version conflicts are not retried automatically.' },
  k8s_set_image: { title: 'Update container image', description: 'Replace the image of one existing regular container in the selected workload; does not add containers or modify init containers.', warning: 'Triggers a deployment change; an incorrect image may cause startup failures or service interruption. Verify the image reference and object version.' },
  k8s_pause: { title: 'Pause or resume Deployment rollout', description: 'Pause or resume the Deployment rolling rollout according to the rollout status argument.', warning: 'Pausing prevents subsequent rollout progress; resuming may immediately continue existing changes. Current Pods are not stopped.' },
  k8s_suspend_cronjob: { title: 'Pause or resume CronJob scheduling', description: 'Pause or resume creation of future scheduled jobs according to the scheduling status argument.', warning: 'Only affects future scheduling and does not stop existing Jobs; resuming may trigger pending jobs allowed by policy.' },
  k8s_delete_pod: { title: 'Delete a Pod', description: 'Delete only the Pod matching both UID and resource version, retaining the grace period and never forcing deletion.', warning: 'Destructive operation that may interrupt requests or lose temporary data. A controller may recreate the Pod; a Pod without a controller may not recover automatically.' },
  k8s_cordon: { title: 'Disable or restore node scheduling', description: 'Set cordon or uncordon according to node scheduling status, without draining or evicting existing Pods.', warning: 'Changes where new Pods can be scheduled and available cluster capacity; the connection must explicitly authorize node management.' },
};
const help: Record<string, [string, string]> = {
  resource: ['Resource type', 'The Kubernetes resource type to query or modify.'],
  namespace: ['Namespace', 'Must be authorized by the current connection; omit for cluster-scoped resources.'],
  name: ['Object name', 'Exact target object name; optional for lists, required for single-object queries and writes.'],
  resourceVersion: ['Current object version', 'Query the object first for metadata.resourceVersion; an update fails if the version changed and requires a fresh read and approval.'],
  labelSelector: ['Label selector', 'For list queries only, for example app=api; does not change connection authorization.'],
  limit: ['Maximum results', 'Return at most 1–100 items; defaults to 25.'],
  continue: ['Next-page cursor', 'Use the cursor from the previous list response; for list queries only.'],
  pod: ['Pod name', 'Exact name of the Pod whose logs to read.'],
  container: ['Container name', 'Optional for logs; image updates require an existing regular container.'],
  tailLines: ['Log lines', 'Read the last 1–500 lines; defaults to 100.'],
  sinceSeconds: ['Recent seconds', 'Read only logs from the last 1–86400 seconds; omit to apply no time filter.'],
  previous: ['Log source', 'Select the current container or the last terminated container.'],
  replicas: ['Target replicas', 'Set 0–10000 replicas; 0 stops all replicas.'],
  image: ['Target image', 'Full image reference; an explicit tag or digest is recommended. Replaces the current image.'],
  paused: ['Rollout status', 'true pauses the Deployment rollout; false resumes it.'],
  suspend: ['Scheduling status', 'true pauses future CronJob scheduling; false resumes it.'],
  uid: ['Pod UID', 'Read metadata.uid first to avoid deleting another Pod recreated with the same name.'],
  gracePeriodSeconds: ['Grace period in seconds', 'Allows 1–60 seconds; defaults to 30. Forced deletion is not supported.'],
  unschedulable: ['Node scheduling status', 'true prevents new Pods from scheduling on this node; false restores scheduling. Existing Pods are not evicted.'],
};
const resourceLabels: Record<string, string> = {
  pods: 'Pod', nodes: 'Node', deployments: 'Deployment', statefulsets: 'StatefulSet', daemonsets: 'DaemonSet', replicasets: 'ReplicaSet',
  services: 'Service', endpoints: 'Service endpoints', events: 'Event', configmaps: 'ConfigMap metadata', persistentvolumeclaims: 'Persistent volume claim',
  resourcequotas: 'Resource quota', limitranges: 'Limit range', namespaces: 'Namespace', persistentvolumes: 'Persistent volume', jobs: 'Job', cronjobs: 'CronJob',
  ingresses: 'Ingress', networkpolicies: 'Network policy', storageclasses: 'Storage class', horizontalpodautoscalers: 'Horizontal Pod autoscaler',
  poddisruptionbudgets: 'Pod disruption budget', roles: 'Role', rolebindings: 'Role binding', clusterroles: 'Cluster role', clusterrolebindings: 'Cluster role binding',
};
const booleans: Record<string, [string, string]> = {
  previous: ['Current container logs', 'Last terminated container logs'], paused: ['Resume rollout', 'Pause rollout'],
  suspend: ['Resume scheduling', 'Pause scheduling'], unschedulable: ['Restore node scheduling (uncordon)', 'Disable node scheduling (cordon)'],
};
export function presentedInputSchema(schema: Record<string, unknown>) {
  return { ...schema, properties: Object.fromEntries(Object.entries(schema.properties as Record<string, Record<string, unknown>>).map(([key, property]) => {
    const [title, description] = help[key]!;
    return [key, { ...property, title, description,
      ...(key === 'resource' && Array.isArray(property.enum) ? { oneOf: property.enum.map(value => ({ const: value, title: resourceLabels[String(value)] ?? String(value) })) } : {}),
      ...(booleans[key] ? { oneOf: booleans[key]!.map((title, index) => ({ const: Boolean(index), title })) } : {}),
    }];
  })) };
}
