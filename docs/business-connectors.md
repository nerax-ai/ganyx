# Gitea and Webhook notifications

These two authoring entry points generate existing OpenAPI resource configurations only; they add no resource type, connector executor or workflow protocol. Saving, publishing, instance credential binding, native approval and Run events all use existing platform interfaces. The service build outputs `dist/apps/server/src/connectors.js`; there is currently no separately published SDK package.

## Definition and installation

After building, use this in a deployment or configuration generation script:

```js
import { defineGiteaTools, defineWebhookNotification } from './dist/apps/server/src/connectors.js';

const repository = defineGiteaTools({
  name: 'repo',
  baseURL: 'https://git.example.com',
  owner: 'team',
  repo: 'service',
  operations: ['getPullRequest', 'getPullRequestDiff', 'listIssueComments', 'commentIssue', 'setCommitStatus'],
});

const notification = defineWebhookNotification({
  name: 'notify',
  baseURL: 'https://notify.example.com/api',
  path: 'events',
});
```

`baseURL`, repository and operation set are fixed when the resource is published; the model cannot change the repository or address through tool arguments. Gitea deployments under subpaths such as `/gitea` are supported. owner/repo accept up to 100 letters, digits, dots, hyphens and underscores, starting with a letter or digit; coverage of every provider naming rule is not claimed. The operation selection must be nonempty and contain no duplicates. Select only operations actually needed; normally do not enable merge for an ordinary review Agent.

Use each generated object as the `spec` in `POST /v1/resources`, for example `{ name: 'Repository review', spec: repository }`. Then call the existing `/publish` and put `{id,revision}` in the Agent's `definition.resources`. Objects can also be serialized to JSON and saved in advanced configuration on the resource page; the platform need not execute user-uploaded JavaScript.

Do not put tool credentials in the configuration above. Create your own connection under Tool Connections or with `POST /v1/tool-connections`: set `origin` to the service's exact origin and `headers.authorization` to `token <Gitea token>` or a Bearer value accepted by the service. Bind it with instance `resourceBindings[resourceId]`. The notification service uses a separate connection owned by the user; if its endpoint truly needs no credentials, explicitly set `credentialRequired: false` in the notification configuration. Do not borrow the Agent author's token.

The service's default network admission, pinned DNS, redirect prohibition, timeouts and response size limits still apply. Allowing internal Gitea/notification endpoints requires the deployer to configure exact origins; resource authors cannot authorize them themselves.

## Gitea tool subset

Tool names are the resource name plus the operation in snake_case, for example `repo_get_pull_request`. All parameters still use the existing OpenAPI tool's `path`, `query` and `body` groups:

| operationId | Parameters and purpose |
| --- | --- |
| `getPullRequest` | `path.index`: read a PR, including current head SHA |
| `getPullRequestDiff` | `path.index`: read the text diff |
| `listPullRequestFiles` | `path.index`: read one page of files |
| `listPullRequestCommits` | `path.index`: read one page of commits |
| `listPullRequestReviews` | `path.index`: read one page of reviews |
| `listReviewComments` | `path.index/reviewId`: read one page of inline comments for a review |
| `getIssue` | `path.index`: read an issue |
| `listIssueComments` | `path.index`: read one page of ordinary issue/PR comments |
| `getCommitStatus` | `path.sha`: read a commit's combined status |
| `listLabels` | Read one page of repository label names and IDs |
| `createPullRequest` | `body.head/base/title`, optional `body.body`: create a PR from an existing branch; does not push code |
| `commentIssue` | `path.index`, `body.body`: create a comment, without automatic deduplication or resend |
| `addIssueLabels` | `path.index`, `body.labels`: add existing label IDs, without creating labels |
| `setCommitStatus` | `path.sha`, `body.state/context`, optional description/target_url: publish a commit status |
| `mergePullRequest` | `path.index`, `body.Do/head_commit_id`, optional delete_branch_after_merge: request a merge of the explicitly approved head |

List operations accept `query.page/limit`, with limit at most 50; the model must explicitly read subsequent pages and cannot claim the first page is the full list. GET operations are read; the rest are write and remain subject to Cortx's native approval gate. Installing the connector does not automatically approve them.

Example tool arguments:

```json
{"path":{"index":7},"body":{"body":"Review finding: a bounds check is missing."}}
```

```json
{"path":{"sha":"0123456789abcdef0123456789abcdef01234567"},"body":{"state":"failure","context":"ganyx/review","description":"One issue needs correction"}}
```

Read operations return Gitea JSON (text for diffs); PR creation returns an object with number/html_url; comments return an object with id; successful merges return null. Responses first undergo the declared minimal structural validation and are then redacted. HTTP errors, missing required fields, exceeded limits or lost permissions return tool failures rather than fabricated success.

The merge tool cannot be generated by default. Before selecting `mergePullRequest`, the caller must actually verify that the target Gitea supports server-side atomic checking of `head_commit_id` and explicitly pass `headGuardVerified: true`. This retains the old Provider's default distrust of unknown safe-merge capability. The flag is the caller's compatibility declaration, not automatic platform detection, authorization or security certification. The tool also requires a 40-character `head_commit_id`, allowing a Gitea that supports this contract to reject a changed head; force_merge is not provided. It is not an automatic review policy, certification of check results or production merge authorization. No actual repository was modified with this tool during development of this project.

## Notification semantics

The notification tool name equals the configured name. Example arguments:

```json
{"body":{"title":"Review requires attention","body":"One issue needs correction.","data":{"issue":7}}}
```

title/body are at most 4000 characters; data is an optional JSON object still subject to existing input depth and size limits. An ordinary JSON POST is sent; any 2xx is a receipt and the result is null, with no JSON response required, so endpoints returning 204 are supported. A receipt does not mean a downstream person has read the message or that the business task succeeded.

This is a **write tool explicitly invoked by the Agent**, not a terminal-state subscription or automatic retry queue. Default deny does not send notifications; interactive mode requires per-request approval by the runner. Notification failures are returned as tool errors and are not automatically resent. If the network outcome is uncertain, check the receiver first; replaying the entire execution cannot eliminate uncertainty. “Sent” in model text is not evidence of external success; inspect the tool result.

Only data explicitly selected in tool arguments is sent; history, raw logs, thinking, credentials and complete artifacts are not automatically attached. Users must still trust the notification recipient and approve outbound content. Known token/Bearer/Basic header values and their bare credentials are redacted in model context, tool results and events; DLP for unknown secrets or arbitrary encodings is not promised.

## Migration boundary with the old platform

This entry point covers the old Gitea Provider's common read, comment, label, status, PR creation and head-guarded merge REST subset. Where the old Provider needs a label name, first call listLabels and then select an explicit ID. Explicit WebhookNotifier sends use the notification resource; automatic platform failure notifications are enabled by the instance setting below and do not depend on a model tool call.

An optional [parallel review / fixbug application example](code-agents.md) is provided: ordinary Agents enable bounded native child execution; actual patch inspection, testing and new-branch push run through a trusted Worker/fixed CLI, followed by separate approval for PR and artifact writes. Calling createPullRequest alone does not establish that code was fixed. The example does not support private Git authentication and does not constitute external real-model quality acceptance. [Gitea raw events](channels.md#gitea-raw-repository-events) are connected to personal identity verification and unified invocation; remaining Actions capabilities require further delivery.

`connector-native.test.ts` uses real Cortx/Synax executors and local HTTP model/Gitea/notification protocol services to verify two users concurrently using their own credentials, default denial, separate native approvals for comments and notifications, and that echoed bare tokens do not leak into the model or events. It is not acceptance of a public Gitea instance, external real model or production repository.

## Automatic platform failure notifications

Expand Automatic Failure Notifications on your instance page, or pass the following when creating or updating an instance:

```json
{
  "failureNotification": {
    "resource": { "id": "notification-resource-id", "revision": 1 },
    "connectionId": "my-notification-tool-connection-id"
  }
}
```

The resource can be generated by `defineWebhookNotification` and published as an ordinary OpenAPI resource. Only one fixed POST operation with the `body.title/body/data` inputs above is accepted; task data cannot fill the path. When credentials are required, the user's own connection must be bound; when they are unnecessary, connectionId can be omitted. The resource need not be included in the Agent's model tool list, and sharing an Agent does not copy this personal notification setting. `null` disables notifications; omitting this field in an update retains the existing setting.

This is the user's explicit authorization to send fixed failure metadata externally, separate from per-call model write-tool approval. It does not change `approvalMode` or grant the model or sub-Agents any write permission. An admitted Run records a fixed notification reference with the selected resource and credential versions. Notifications are sent only for accepted Runs ending in `failed`, including output validation, Run budget, timeout and execution failures; success, cancellation, interruption and requests rejected before Run creation do not send one.

The request is fixed:

```json
{"title":"Agent execution failed","body":"invalid_output","data":{"runId":"…","instanceId":"…","agentId":"…","status":"failed","errorCode":"invalid_output"}}
```

Input, output, history, raw exception messages, thinking, tool results and credentials are not attached. Error codes come only from a bounded set of safe platform categories; other exceptions become execution_failed. The platform does not change a failed Run to success or repeat the Agent because a notification failed.

Each Run's notification state is stored in the existing Run snapshot without adding an invocation queue: `pending`, `sending`, `sent`, `skipped` or `uncertain`. It can be viewed and refreshed on the page and through GET Run. At most 256 notifications may be pending/sending, including at most 32 per user, with at most eight sends at once; at capacity, a new Run configured with notifications is rejected before execution. Outbound traffic reuses existing DNS/IP pinning, credential destination restrictions and HTTP tool transport without redirects, with at most five seconds per attempt and no automatic retry.

Authorization is rechecked before sending, after network admission and on return. Disabling or replacing an instance's notification, archiving, revoking Agent/resource permissions, rotating credentials or revoking the initiating application Token prevents related pending notifications. Disabling and restoring the original configuration does not revive old notifications. In-flight I/O is canceled, but an external write already sent cannot be retracted and is conservatively marked uncertain. Shutdown cancels and waits for in-flight I/O. Restart continues unattempted pending notifications and marks prior sending records uncertain, without rerunning the model or automatically resending. The same SQLite database still uses one service process; distributed exactly-once and human readership are not claimed.

`failure-notifications.test.ts` covers host failures, timeout/budget, idempotency, capacity, revocation, shutdown/recovery and uncertain writes. A browser additionally verifies personal settings and status display through actual Cortx output validation failure and real local notification HTTP. The upstream remains a local protocol fixture.
