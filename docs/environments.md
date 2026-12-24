# Personal environments and secure tool connections

The same tools and Agents can be reused by different users in different environments. Tool definitions are shared, not connection credentials. Ganyx manages generic environments, encrypted connections, personal bindings, and revocation; Kubernetes is an optional ordinary Cortx Extension installed by the deployer, not a core platform module.

## Three kinds of content and their boundaries

| Content | Location | Visible to the model | Storage |
| --- | --- | --- | --- |
| Environment name, purpose, instructions | Environment `notes` | The selected environment's notes are sent to the selected model as untrusted user data | Ordinary database text readable by the owner |
| REGION, PROFILE, ordinary configuration text | Environment or connection `configuration` | Not sent proactively; supplied only to bound trusted tools | Ordinary database text readable by the owner; unsuitable for secrets |
| Tokens, API keys, and similar | Tool connection `secrets`; legacy HTTP connections use `headers` | Not included in tool input schema, Agent definitions, or normal model messages | AES-256-GCM, cryptographically bound to owner, connection ID, and version; not echoed by the API |

`configuration` and `secrets` are bounded string dictionaries, not actual process environment variables. Tool code reads `connection.environment.REGION` and `connection.secrets.token`; the model supplies business parameters and does not need the keys. The platform does not perform `${...}` interpolation, modify global `process.env`, or give connection secrets to generic shells, Hooks, or ordinary user scripts.

Notes grant no permissions and cannot change the tool allowlist. Do not put secrets in notes, Agent instructions, ordinary configuration, or task text. The platform is not a general-purpose data loss prevention system: known connection secrets are redacted from model context, results, and events, but unknown keys, encoded variants, and third-party business data cannot be guaranteed to be recognized. Reading logs also sends business data to the selected model; users should confirm what may be sent externally.

## Using the interface

1. The deployer installs and reviews the necessary code Extension; ordinary users cannot upload executable JS.
2. Under Resources, create a native Extension resource, select the exact version and contributions in the deployment directory, validate, and publish it. The Agent references and publishes the resource.
3. Under Connections → Tool Credentials, select the connection type declared by the tool and enter your destination, ordinary configuration, and secrets. Secrets are not echoed. When editing, leave all secret fields empty to retain the existing keys; entering new content replaces the secret dictionary.
4. Under Connections → Personal Environments, create environments such as staging and production. Notes are model-readable; tool-specific text configuration is not sent to the model. Use the name selector to bind published resources to your matching connections. Advanced bindings for multiple MCP services still use the existing JSON format.
5. In the Agent's My Instances, select a model connection and personal environment. One Agent can have multiple instances, for example one each for staging and production; different users can bind their own clusters.
6. Open a session and execute. Tools use your own identity and the pinned environment/connection versions, not the Agent author's credentials.

Resources in an environment that the current Agent has not selected do not automatically become tools. Instances and environments can each supply bindings, but different bindings for the same resource cause an explicit error rather than silent override. Environments cannot reference another user's connections; shared Agents, resources, or Plugins do not share environments or history.

## API examples

These management APIs accept only personal login sessions; application tokens and Bots cannot manage environments or keys. Cookie writes still require a same-origin Origin and CSRF. Example IDs and tokens are placeholders; do not commit real credentials to Git.

Create a connection (the Kubernetes type must already be installed by the deployer):

```json
POST /v1/tool-connections
{
  "name": "staging-cluster",
  "kind": "kubernetes",
  "origin": "https://cluster.example.com:6443",
  "configuration": {"namespaces": "default,monitoring", "ca": "Trusted CA in PEM format; omit to use the system CA"},
  "secrets": {"token": "Read-only ServiceAccount token"}
}
```

Create an environment and bind the connection using the **resource ID**, not the tool name or pluginId:

```json
POST /v1/environments
{
  "name": "staging",
  "notes": "Test environment; default is the business namespace and monitoring is the monitoring namespace.",
  "configuration": {"REGION": "cn-east"},
  "connections": {"resource-id": "connection-id"}
}
```

Set `environmentId` with `POST /v1/instances` or `PATCH /v1/instances/{id}`; pass `null` to clear the binding, or omit it in PATCH to retain it. Runs continue to use `/v1/runs`, without a new execution protocol. The response's `environment` contains only id/revision.

`GET /v1/environments` is paginated; `GET/PATCH/DELETE /v1/environments/{id}` manage your own environments; `PATCH {enabled:false}` disables one. `DELETE /v1/tool-connections/{id}` deletes your connection. `GET /v1/environment-audit` returns your latest 100 environment/tool connection actions, recording only object, action, version, and time, not configuration values or secrets. Deleted environments and connections cannot be restored; deleting an environment does not delete its tool connections.

Each environment change increments its version and stops related active Runs. Changing connection credentials or execution configuration, or disabling/deleting a connection, also invalidates old bindings. Authorization is rechecked before and after tool execution and before model calls. Already-sent network requests cannot be recalled, and malicious native code that ignores cancellation cannot be forcibly killed.

A Session pins the environment id/revision, including “no environment.” Create a new session after switching or modifying an environment to prevent history from the previous environment entering the new one; even switching back to an environment with the same name does not automatically reuse the old version. Existing pinned Run semantics for ordinary model/instance configuration remain unchanged.

## Write reusable tools directly without another HTTP service

Trusted deployed tools use the same authoring entry point and return an ordinary `CortxPlugin`. The following is `extensions.mjs` in the project root; compile production TypeScript code first.

```js
import { defineConnectedTool } from './dist/apps/server/src/resource-authoring.js';

export default [defineConnectedTool({
  pluginId: '@example/inspection', version: '1.0.0', name: 'inspect', sideEffects: 'read',
  inputSchema: {type: 'object', properties: {}, additionalProperties: false},
  connection: {
    kind: 'business-service',
    configurationSchema: {type: 'object', properties: {}, additionalProperties: false},
    secretSchema: {type: 'object', properties: {token: {type: 'string', minLength: 1}}, required: ['token'], additionalProperties: false},
  },
  async execute(input, tool, connection) {
    // Only trusted code here can read connection.secrets.token; do not output, log, or pass it to the model.
    // Real requests must pin the method and destination, validate business parameters, limit output, and honor tool.signal.
    return {success: true, output: {status: 'healthy'}};
  },
})];
```

The third runtime argument is `{origin, configuration, secrets, environment}`. The factory binds the user's connection in the current run scope, checks revocation before and after execution, and redacts output again; errors do not expose underlying exceptions. Connection types come from the deployment directory; no separate generic secret registry is created. If multiple tools share a kind, a connection must satisfy the field declarations of all those tools; keep declarations for the same kind consistent.

The shorthand is not a malicious-code sandbox: trusted code still has the service process's permissions. `sideEffects:'read'` cannot make arbitrary code read-only. Ordinary users can still configure HTTP/OpenAPI/MCP or standard Plugins; these entry points do not receive raw native secrets.

## Optional Kubernetes Extension

After building, create a deployment module in the project root:

```js
import { createKubernetesExtensions } from './dist/apps/server/src/extensions/kubernetes.js';
export default createKubernetesExtensions({allowedPrivateOrigins: ['https://192.168.0.20:6443']});
```

Load it with `GANYX_EXTENSION_MODULE=/absolute/path/to/ganyx/extensions.mjs npm start`. The platform's `GANYX_ALLOWED_PRIVATE_ORIGINS` must also permit the same exact origin; both are approved by the deployer and cannot be expanded by user configuration. Public HTTPS still uses DNS/IP pinning and TLS certificate verification. Put a private CA in connection `configuration.ca`; this does not disable verification. Only a token and optional PEM CA are accepted; kubeconfig with executors, exec-auth, and client private-key imports are unsupported.

Each tool is `@ganyx-k8s/<tool-name>` and its contribution reference is `<pluginId>/<tool-name>`. The current version with English operation/parameter/risk declarations is uniformly `0.3.0`; it does not replace installed identities for old `0.1.0/0.2.0` versions. Old resources must retain the old deployment module, or explicitly select the new version and republish; upgrades are not silent. When creating/editing an Agent, select tools directly in the Deployment Tool Catalog; on save, private published resources are created or reused only for selected contributions. Alternatively publish manually from Resources and choose from Published Resources. All tools may share one connection owned by the user; unselected tools are not offered to the model. See [tool presentation](tool-presentation.md) for declarations.

| Tool | Input | Returns |
| --- | --- | --- |
| `k8s_resources` | `resource` required; `namespace` required for namespaced resources; optional `name`, or list `limit` (default 25, maximum 100), `labelSelector`, `continue` | Filtered Kubernetes object/list, with truncation notice if too large |
| `k8s_logs` | `namespace`, `pod` required; optional `container`, `tailLines` (default 100, maximum 500), `sinceSeconds` (maximum 86400), `previous` | `{logs, limited:true}`, at most 32768 characters, with common secret patterns redacted |
| `k8s_metrics` | `resource: pods/nodes`; `namespace` required for pods; optional `name` | Filtered metrics API JSON; cluster must provide metrics-server |
| `k8s_version` | `{}` | Cluster version information |
| `k8s_events` | `namespace`; optional `name` (related object name), `limit` (default 25, maximum 100) | Namespace event list |
| `k8s_rollout_status` | `resource: deployments/statefulsets/daemonsets`, `namespace`, `name` | metadata, status (generation/conditions/replica counts, etc.) and desiredReplicas; one query, no polling |
| `k8s_pod_health` | `namespace`, `name` | Pod metadata/status, including conditions and container readiness/restart/exit status |

The resource allowlist includes pods/services/events/configmaps, common workloads, storage, quotas, network and RBAC metadata, and more; see the tool schema for the full enumeration. Cluster-scoped resources do not accept namespace. Namespaced resources can access only the connection's comma-separated `namespaces` list; all-namespace aggregation is unavailable. Queries issue fixed GETs only, rejecting Secrets, exec, attach, port-forward, arbitrary URLs/methods/commands; sensitive fields such as env, data, and annotations are filtered. Request timeout is 8 seconds, response read limit 512 KiB, and structured output limit 32 KiB.

### Approved write tools

Writes require all of: the Agent selects the tool, your connection has `configuration.access: "read-write"`, cluster RBAC permits it, the Run has `approvalMode: "interactive"`, and you approve each request. Missing `access` or `read-only` remains read-only; existing Agents do not automatically gain write tools. Node changes additionally require `configuration.allowNodes: "true"`; this is cordon/uncordon, not drain.

Write tools share `name` and the current `resourceVersion`; all except node tools also require `namespace`. First read the current version using a query tool. Workload write names are limited to 63 characters, node names to 253, resourceVersion to 64, and image to 256. The total length of valid complete parameters is at most 760 characters to fit Cortx's 800-character final-parameter approval preview. This is not an arbitrary JSON/patch execution entry point.

| Tool | Additional parameters | Behavior |
| --- | --- | --- |
| `k8s_scale` | `resource: deployments/statefulsets/replicasets`, `replicas: 0..10000` | JSON Patch modifies `/scale`; 0 stops all replicas and still requires approval |
| `k8s_restart` | `resource: deployments/statefulsets/daemonsets` | Updates the fixed restartedAt annotation on the Pod template; Kubernetes still controls rollout strategy |
| `k8s_set_image` | Same `resource` as above, `container`, `image` | Replaces only an existing ordinary container image; does not add containers or handle init containers |
| `k8s_pause` | `paused: true/false` | Pauses/resumes a Deployment rollout |
| `k8s_suspend_cronjob` | `suspend: true/false` | Pauses/resumes future CronJob scheduling; does not stop existing Jobs |
| `k8s_delete_pod` | `uid`; optional `gracePeriodSeconds: 1..60` (default 30) | Destructive: deletes one Pod with UID/resourceVersion, without force; a controller may recreate it |
| `k8s_cordon` | `unschedulable: true/false` | Prevents/resumes scheduling new Pods on a node; does not evict existing Pods |

Every PATCH includes an atomic resourceVersion test; image changes also check the container name, and restart/image changes first read the object using a fixed GET. A changed version or UID fails immediately and requires a new query and approval; no automatic overwrite occurs. HTTP failures, conflicts, and timeouts are not retried. A timeout or disconnect may occur after the cluster accepted the operation; check actual state before deciding what to do next. Returned Kubernetes JSON remains redacted and length-limited. API success does not mean the rollout is complete; query status separately.

Approval binds only the current Run's specific native request and final parameters; it cannot replace parameters or approve later calls. Denial, default deny, cancellation, expiry, revoked authorization, or changes to the instance/connection prevent old approvals from executing. Application tokens/Bots cannot approve on a person's behalf. Sub-Agents do not inherit approvals for delegation or parent tools; interactive mode still requires approval of each actual child tool, and default deny rejects them. Enable human interaction in the session's Execution Limits; API calls must also enable interactive and a logged-in user must answer through `/v1/runs/{id}/answer`.

Approval parameters are specifically for the current Run owner to review. They show parameters such as namespace already provided by the model, without injecting tool-only configuration. Original secrets remain redacted; if the final parameter preview contains a known key, execution safely aborts rather than approving blindly. External tool approval also lists the names, addresses, and pinned versions of all tool connections bound to the Run; this does not imply this call operates on all connections. The page does not allow approval if a connection is revoked, its version changes, or it cannot be loaded. Ordinary model context, tool results, history, and other events continue to filter tool-only configuration and secrets. Do not decide based only on model-generated explanations; verify the target connection, tool name, namespace, object name, version, image/replica count, and other actual parameters.

Also configure least-privilege ServiceAccount/RBAC for the cluster. Grant query connections only the required resource get/list and pods/log GET in selected namespaces; do not use cluster-admin, node administrator kubeconfig, or permissions for secrets/exec. For writes, preferably create a separate connection and ServiceAccount and grant only the required `deployments/scale`, `statefulsets/scale`, or `replicasets/scale` patch, `deployments/statefulsets/daemonsets` get/patch, `cronjobs` patch, or `pods` delete in selected namespace Roles, without also granting create/update/deletecollection. Use `resourceNames` to narrow targets where possible; select only needed tools and RBAC permissions on both sides. Kubernetes patch RBAC has no field-level restriction; the Extension's fixed patches are an additional constraint, not a substitute for RBAC. Node get/patch is a high-risk separate ClusterRole grant and should be further restricted with `resourceNames`. The namespace list does not restrict cluster-scoped query resources such as nodes; RBAC decides access. Read-only does not mean data is nonsensitive; unknown secrets in logs cannot be completely recognized automatically.

The first version does not include general filesystem access, automatic .env/kubeconfig execution, arbitrary secret-bearing shells, malicious multi-tenant code execution, or automatic authorization of real clusters. This round's tests used temporary databases, synthetic credentials, actual Cortx/Synax, and local HTTP/TLS protocol services; they do not imply connection to or modification of a real production cluster.
