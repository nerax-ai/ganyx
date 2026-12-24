# Ganyx API usage

The current HTTP contract is available at GET /openapi.json; docs/openapi.json is the reproducibly generated version. HTTP/OpenAPI/remote MCP, restricted standard Plugins/trusted Extensions, the management UI, Webhook/Slack/Gitea, native sub-Agents and a subset of trusted Worker/CLI/Actions are integrated. See the module documentation for supported and rejected operations. A real Slack workspace, external model/decision performance and final delivery remain uncertified; full platform acceptance is not claimed. See [channels](channels.md) for channel configuration, personal bindings and signature verification over original content.

[Gitea and Webhook notifications](business-connectors.md) provides a concise authoring entry point that generates ordinary OpenAPI resources without adding a dedicated API, authentication or runtime service. Use the resources, tool connections, instance bindings and Run interfaces described here.

## Identity and authorization

POST /v1/auth/register registers an account; POST /v1/auth/login signs in.

Browsers use cookie mode by default: login requires a same-origin Origin and returns csrfToken; subsequent mutation requests carry Origin and x-csrf-token. GET /v1/auth/me can recover the CSRF Token. Cookies are HttpOnly and SameSite=Strict, with Secure and the __Host- prefix under HTTPS.

API clients explicitly pass mode=token at login to obtain an eight-hour Bearer session for which only a digest is stored. Production applications should create a separate application Token using POST /v1/tokens with name, agentIds, scopes and expiresInDays. Scopes include only agents:read, runs:read and runs:write; they do not grant connection, authorization, publishing or Token management capabilities. The raw Token is returned only on creation; GET /v1/tokens does not return secrets, and DELETE /v1/tokens/{id} revokes the Token and cancels active Runs it initiated.

Identity always comes from the authentication context; userId in request input cannot impersonate another user. Both inaccessible and nonexistent resources may return 404.

## Create and use an Agent

1. POST /v1/agents: name, description, definition. The definition contains instructions, inputSchema, optional outputSchema, capabilities and resources.
2. POST /v1/agents/{id}/publish: visibility is private or public, producing an immutable revision. Drafts do not automatically affect published definitions; non-editors can read only published content.
3. POST /v1/connections: name, protocol, baseURL, model, apiKey, capabilities. Supported protocols are openai-chat, openai-responses and anthropic. The first two normally use a baseURL ending in /v1; the Anthropic Provider supplies /v1/messages itself, so its baseURL is the service root. Connection responses omit apiKey.
4. POST /v1/instances: agentId, name, connectionId, optional revision, isDefault and environmentId. Instances belong to their users and cannot reference the author's or another user's connection. Incompatible model capabilities return 422.

Manage personal environments with `/v1/environments` and `/v1/environments/{id}`; `environmentId:null` clears an instance's environment. Environment configuration and credentials are not part of the shared definition. A Session fixes the environment id/revision; switching or modifying the environment requires a new session. Deployment-declared tool connection types use `kind/configuration/secrets`; legacy HTTP continues to use `headers`. Secrets are write-only. Deleting an environment or connection, disabling it or rotating it revokes affected Runs. See [environments and tool connections](environments.md) for interfaces, examples, audit and security restrictions.

Discover with GET /v1/agents?scope=discover; use scope=mine for your own definitions. Permissions distinguish view/use/copy/edit/publish/manage. Use can be granted independently, while definition operations also require view. Public publication grants view, use and copy, not edit, and does not share keys or usage history.

Discovery includes private published Agents with explicit view grants, without exposing the author's unpublished drafts. A definition with only use permission remains unreadable. Agent responses include allowedActions for the current caller; application Token actions are further restricted by scope. PUT /v1/agents/{id}/grants accepts either userId or username and actions; empty actions revoke the grant. GET on the same path lists grants with pagination and requires manage. GET /v1/agents/{id}/revisions paginates published revision summaries; the individual revision endpoint reads an immutable definition.

PATCH /v1/instances/{id} can change name, connectionId, revision, isDefault, archived, resourceBindings and extensionConfigurations; only the user's own valid connections and authorized revisions may be bound. Personal Extension configuration overrides must be bound to the selected resource revision and explicitly reset or refilled on upgrade, without changing shared defaults; see [resources and tools](resources.md). Setting a default atomically clears the same user's previous default for that Agent. Ordinary rebinding affects subsequent Runs only; accepted executions retain their original configuration. Continuing an old Session uses the new binding, so start a new Session if history should not be mixed. Archiving clears the default binding and cancels active Runs for the instance; restoring it does not silently restore the default.

Creating or updating an instance can also set `failureNotification: {resource:{id,revision},connectionId?}`, explicitly authorizing the platform to send safe failure metadata to a fixed notification operation on the owner's behalf. `null` disables it; omission during an update preserves it. The notification need not be added to Agent tools and does not grant the model write permission. Run `failureNotification.status` can be queried for pending/sending/sent/skipped/uncertain; uncertain sends are not automatically retried. See [automatic failure notifications](business-connectors.md#automatic-platform-failure-notifications) for payloads, permissions and capacity.

PATCH /v1/agents/{id} requires edit to modify a draft and manage to change archived. Archiving blocks new execution and copying by everyone and cancels related Runs, while retaining revisions, grants and caller history. Restoring permits authorized use again; publishing is unavailable while archived. Lists hide archived Agents and instances by default. `includeArchived=true` finds them in the owner's management lists; discovery never shows archived Agents. Archiving does not physically delete data.

PATCH /v1/connections/{id} is the unified entry point for connection configuration, apiKey rotation and enabled state; duplicate /rotate and /disable routes are no longer retained. Renaming alone does not affect execution. Changes to model, endpoint, protocol, capabilities or key create a new credential configuration version, revoke the old version and cancel related Runs. Disabling likewise cancels; re-enabling creates a new version. None returns the key. Omitted fields retain their values in partial updates rather than receiving creation defaults.

The management lists above use limit/cursor, defaulting to 50 with a maximum of 100, ordered by creation time/id descending, and return an optional nextCursor. Permissions are filtered before SQL pagination, without silently truncating to 200 records. Revision and grant lists also use opaque cursors, ordered by revision number and user id respectively; cursors are not page numbers and cannot be reused across lists.

## Execution

Logged-in users can use `GET /v1/extensions` to see exact versions of deployer-provided native Extensions and optional Agent contributions; application Tokens cannot access it. `kind: extension` uses the same draft, validation, publication and revision interfaces as other resources; it accepts neither uploaded code nor caller-granted trust. See [resources and tools](resources.md) for configuration and the TypeScript authoring entry point.

A standard Plugin directory can first be inspected with `POST /v1/plugins/inspect`, then created and published using the existing resource API. A Plugin reference in an Agent's definition.resources may specify selection, which can only narrow the IDs allowed by the published revision; Run resources record the effective selection. See [resources and tools](resources.md) for configuration and outstanding limitations.

Inspect resource items include requiresTrust. A native executable command Hook can be saved and published, but the deployer must approve the published revision's exact digest before it is selected for execution; otherwise the result is 403 plugin_trust_required. Uploaders cannot grant themselves trust through the API; unsupported Hook types still return explicit errors.

An instance's resourceBindings directly specifies connection IDs for standalone HTTP/OpenAPI/MCP resources. When a Plugin contains multiple remote MCPs, bind each with `{ "<plugin-resource-id>": { "<native-mcp-resource-id>": "<my-connection-id>" } }`. Service URLs come only from the original Plugin declaration and cannot be overridden in bindings. Run.resources.bindings records each connection's ID/version and never returns credential headers. Binding updates affect subsequent Runs only; connection rotation or disabling revokes access according to the version actually used.

```http
POST /v1/runs
Authorization: Bearer <APPLICATION_TOKEN>
Content-Type: application/json
Idempotency-Key: unique-business-request

{
  "agent": "alice/ops",
  "input": {"prompt": "Check cluster status"},
  "waitMs": 0,
  "timeoutMs": 120000,
  "maxTotalTokens": 8192
}
```

`maxTotalTokens` includes input, output and subsequent tool rounds; it defaults to 8192 and is capped at 32000. Ordinary execution allows at most 4096 output tokens per call. When the total budget exceeds 8192, the per-call limit without sub-Agents rises to half the total budget, rounded down. Actual requests are also constrained by the remaining budget and estimated input. With sub-Agents enabled, the budget is still shared and each call is capped at 4096. For long code, use Execution Limits → Long Code Preset in a new session (24576, 180000 ms), after checking model and group member output limits and costs. Ordinary text can be continued within budget; incomplete tool calls explicitly truncated upstream are not executed. For `model_output_truncated` or `budget_exceeded`, split the task, shorten history or adjust the budget.

agent accepts an ID, the current user's own name, or owner/name, and uses the caller's configured default instance. Alternatively use instanceId or the optional selection below; exactly one of the three must be specified. input must conform to the published revision's inputSchema and need not be a prompt object.

By default the response immediately returns 202 and id/instanceId/sessionId/revision. waitMs is capped at 30000; a Run that finishes within that time returns 200, otherwise 202. A failed result has status failed and is not a successful model answer. The response Location points to GET /v1/runs/{id}.

GET /v1/runs/{id}/events returns SSE. event is the type, id is an increasing sequence number, and data is JSON containing runId/sequence/type/data/timestamp. Events include queued/running, text_delta, thinking_delta, tool events, model requests/usage and terminal states; only actual events are returned, and model thinking is not fabricated.

Adjacent text or thinking deltas of the same type may be merged. Concatenate by event sequence and do not estimate Tokens from the number of events. After disconnection use Last-Event-ID or ?after=N to replay; a cursor beyond the latest sequence returns 400. The server rechecks subscription identity and sends subscription_error and closes the stream if authentication is revoked. Personal login sessions can see tool calls in the corresponding event data. Application and channel Tokens can access only authorized Runs and do not receive Run.interaction. For human interaction, native questions and tool argument events (tool_use), these Tokens receive only outer information such as event type and cursor, with data as an empty object. The owner's review record is not rewritten.

Business input, answers, history and deltas are protected using credential values bound to this execution; the platform does not guess whether variables or query parameters in code are secrets. Explicit credential fields returned by tools are masked; diagnostics, errors and external notifications still follow stricter rules. Do not place credentials in prompts or files: arbitrary unbound private text is not automatically recognized. Historical content already replaced is not automatically restored.

POST /v1/runs/{id}/cancel explicitly cancels. Supply sessionId to continue a Session on the same instance; an active Run returns session_busy. Idempotency keys are scoped to the same user; the same key with a different request returns 409. waitMs does not change request semantics.

Deleting a Session does not immediately release used idempotency keys. In the same transaction the platform clears Runs and events, while retaining for 24 hours a digest of the user/key combination, the original request digest and expiry, without the raw key, session body or answer. During that period, the same key and parameters return 409 `idempotency_deleted` (the request was handled and history is no longer available); the same key with different parameters returns 409 `idempotency_conflict`. Expired digests are cleaned at startup and subsequent deletions and no longer block new requests after expiry. This window does not replace business deduplication in external systems; when uncertain whether a write took effect, check first instead of automatically retrying with a new key. Unconfirmed channel delivery still returns `webhook_event_interrupted`.

`model_usage` corresponds to one call; Run `usage` aggregates automatic continuations and reservations for interrupted calls. Missing components are estimated from reservations while known components are retained; a whole 0/0 pair is treated as missing for compatible endpoints. `estimated` means the aggregate contains estimates. `text_delta` is incremental and `text` is the current answer snapshot; do not concatenate the two event types.

The cancellation endpoint waits up to 30 seconds for executor cleanup. If cleanup is still in progress, it returns the current active state and can be polled again. The Session lock and concurrency slot remain occupied during cleanup; only a terminal state means the local executor has ended. SSE disconnection is not cancellation and cannot undo external side effects already issued.

GET /v1/runs and GET /v1/sessions support limit/cursor, default 50 and maximum 100, with optional nextCursor. Runs can be filtered by sessionId and Sessions by instanceId. GET /v1/sessions/{id} reads metadata; DELETE removes stopped sessions and Run/event history, returns 409 for active sessions and does not refund consumed quota.

## Run artifacts

`GET /v1/runs/{id}/artifacts` lists private artifacts; `/artifacts/{artifactId}` reads one item's metadata, with `/preview` or `/content` appended for a safe preview or attachment download. Reads follow Run ownership; application Tokens additionally need `runs:read` and authorization for the corresponding Agent. `DELETE /v1/runs/{id}/artifacts/{artifactId}` permanently deletes an artifact and is allowed only for the owner's personal session; Cookies still require CSRF. Sharing an Agent does not share artifacts.

The model saves text through the optional native `save_artifact` tool; trusted Workers save Base64 files under the current lease. There is no upload API allowing ordinary users to specify owner/path. See [Run artifacts](artifacts.md) for quotas, approval, persistence and security boundaries.

## Human approval and answers

`POST /v1/runs` accepts `approvalMode: "interactive"`; the default is `deny`. The API does not accept `full-access`. Native tools requiring approval pause at Cortx's gate before any tool request is sent. Read-only declarations still require trusted review; approval does not replace code or network admission.

While waiting, `Run.interaction` contains a platform-generated `requestId`, `kind` (`approval` or `question`), redacted `prompt`, tool context preview, optional `allowedResponses` and `expiresAt`. The request belongs to this user's Run; it is not a reusable Provider tool ID. Waiting still counts against the original Run's timeout, concurrency and token reservation; it is not a new execution queue.

```http
POST /v1/runs/<run-id>/answer
Authorization: Bearer <PERSONAL_LOGIN_SESSION>
Content-Type: application/json

{"requestId":"read-from-current-Run.interaction","response":"yes"}
```

Only the Run owner's own personal login session is accepted, with same-origin and CSRF still required for Cookies; application Tokens and channel/Bot identities lack this permission. Approval accepts only `yes` / `no`; ordinary questions accept limited choices or answers of at most 4096 characters. Replacement tools, arguments, permissions or execution configuration cannot be submitted. Before approval, recheck Agent/resource permissions, credentials and instance bindings, then check consistency against the captured native request and runtime incarnation.

200 means the native request accepted the answer, not that the tool or business task succeeded; continue querying the same Run. Rejection blocks only that tool call; the model may finish another way. To cancel the whole task call `/cancel`. Duplicate, concurrently processed, cross-Run, expired, revoked, reconfigured-instance or post-restart answers return conflicts and are not replayed automatically. Ordinary instance rebinding preserves the fixed configuration of accepted Runs, but an old Run waiting for human interaction is canceled; old approval cannot authorize new configuration.

If the response is uncertain, reread the Run and events. `interaction_requested`, `interaction_answer_submitted`, `interaction_answered` and `interaction_closed` enter the existing persistent event stream; submission records are bound to the actual user and answers are redacted. Cancellation immediately closes the approval entry point, but the Run releases its slot only after executor cleanup. Restart marks the Run interrupted and removes answerable requests without restoring old approvals; historical events remain auditable. The current bridge supports native string questions/tool approvals and does not claim support for every rich interaction form or cross-process recovery.

## Optional Agent / model selection

An explicit agent/instanceId executes directly by default and does not depend on Jev; runtime assistance is enabled only by explicitly adding guidance below. Decisions are disabled by default in the deployment and require a separate deployer decision account when enabled. GET /v1/decision-policy returns current enabled state, policy id, provider, HTTPS endpoint, model, data sharing and cost descriptions. Application Tokens require runs:write to read the policy or initiate selection.

```json
{
  "selection": {
    "instanceIds": ["my-general-instance", "my-specialist-instance"],
    "context": "Separately prepared task summary; only this context may be sent to the decision service",
    "consent": {"policyId": "id read from the current policy", "dataSharing": true, "cost": true},
    "fallbackInstanceId": "my-general-instance"
  },
  "input": {"prompt": "The actual task input, not automatically sent to the decision service"}
}
```

Candidates must be the caller's existing instances (at most 32), so the selected instance fixes both Agent and model binding; the model cannot create permissions or connections. Ownership, Agent use, application Token allowlist, model capabilities and inputSchema are filtered before calling. Only explicit context, viewable published descriptions and model identifiers/capabilities are sent; private instructions, automatically attached input/history and model credentials are not sent. A runs-only Token does not send Agent descriptions. A changed policy requires renewed consent. Costs are charged to the deployer-configured decision account, separate from the user's BYOK; free calls are not promised.

The default decision timeout is 2.5 seconds and minimum confidence is 0.8. Low confidence, errors or timeout permit only an explicitly listed and currently authorized fallbackInstanceId. If none is configured, the result is 422 decision_unavailable; no other model is called automatically. Identity, permissions, instance and credential version are rechecked after selection; revocation or rotation during selection does not silently rebind. Decisions occur before Run admission; POST disconnection or cancellation can interrupt this bounded phase before a Run is created. Disconnection after Run acceptance does not cancel execution. Selection is only for new sessions; later requests carry the returned instanceId/sessionId.

Successful selection or controlled fallback is recorded in the same Run.decision and decision event, without storing context. Available decision model usage is recorded separately from task model token accounting; unknown usage is not treated as zero. Concurrent retries of the same idempotent request coalesce into one decision; replay of an already created Run does not decide again. Failures or interruptions before Run creation have no durable idempotency result, and retries may incur decision charges again; do not treat this as payment-grade exactly-once. timeoutMs limits Run execution; decisions have the separate bounded timeout above.

This entry point covers Agent routing and model selection. Runtime resource narrowing and advice use the same decision service, as described below. The [direct/rules/bounded decision comparison tool](decision-benchmark.md) has verified success-rate, p50/p95 and available-cost calculations with pre-labeled local protocol samples; real external Jev quality has not yet been accepted.

## Optional runtime assistance

Add `guidance` to the same `POST /v1/runs` request; it can be combined with an explicit instance, Agent or new-session `selection`. It is enabled separately for each Run and does not change the Agent/instance's persistent resources or model binding:

```json
{
  "instanceId": "my-instance",
  "input": {"prompt": "The actual task input"},
  "guidance": {
    "context": "Separately prepared context, without automatically attached task input or history",
    "consent": {"policyId": "id read from the current policy", "dataSharing": true, "cost": true},
    "maxTools": 4,
    "maxSkills": 2,
    "advice": true,
    "fallback": "fail"
  }
}
```

`maxTools` and `maxSkills` can each be omitted; when enabled, each is a limit from 1–8. `advice` defaults to false, and at least one of the three must be enabled. Narrowing uses one bounded selection's positive-probability ranking and retains at most the specified number; missing or zero probabilities are not filled in as invented preferences. Candidates already within the limit are retained directly without incurring that decision cost.

Tool narrowing reuses native `beforeModelRequest` and execution authorization: it both reduces the list visible to the model and prevents execution if the model guesses a removed tool. Native Skill/sub-Agent helper tools do not count toward the business tool limit and are retained only when already enabled; they grant no extra capability. Skill narrowing reduces actual `pluginResources` before the native Session is created, rather than merely hiding them from the prompt; explicit `/Skill` is retained preferentially. Command, Agent role, Hook and MCP references are not mistakenly removed by Skill filtering.

`advice` adds fixed clarification, direct completion, delegation or safe recovery suggestions through the native lifecycle; delegation candidates are omitted when sub-Agents are disabled. After failure, only the failed stage is sent, not tool arguments, results or original model errors. Advice does not automatically approve tools or replay model requests or writes after fatal errors; actual child execution continues to follow existing permissions, budgets and cancellation policies.

Assistance requires the Agent's view and use permissions; application Tokens additionally require `agents:read` and `runs:write`. Calls with only use can still execute directly but cannot additionally authorize the decision service to read definition metadata. Resource and view permissions are checked before and after each outbound request, and known bound credentials are redacted from context and candidate names/descriptions. Schema, Skill bodies, private Agent instructions, task input and history are not sent.

`fallback` must be explicit: `fail` marks the Run failed with `decision_guidance_unavailable`; `original` explicitly retains that stage's original authorized set or ordinary execution behavior and records the fallback. It does not fall back to another model or the author's credentials. Each Run allows at most 12 assistance decisions, with at most 128 candidates and a 48KB request per decision. Each remains subject to the deployer's decision timeout and the original Run's overall deadline; sub-Agents do not reset the count. Cancellation and revocation prevent late decisions from continuing to call the model. Decision usage is recorded separately and not mixed into the BYOK token budget; it is not a hard cost cap.

Selections, shortlists, explicit Skill priority and unavailable fallbacks are recorded in the current Run's persistent `decision_guidance` events and read through existing SSE and history APIs. Assistance context is not stored, and no new decision database or execution loop is created. The same idempotent request for an existing Run does not decide again.

## Validation and errors

Input/output use a bounded subset of JSON Schema draft-07: at most 64KB and 512 nodes. Standard format validation is supported; references and custom regular expressions are rejected, and unknown keywords are not silently ignored. Invalid input is rejected before a model call. Invalid structured output fails the Run instead of passing raw text off as structured output.

Common errors: 401 unauthenticated, 403 operation or Token scope disallowed, 404 nonexistent/inaccessible, 409 idempotency/session/binding conflict, 413 request too large, 422 incompatible model/input/output/configuration, 429 concurrency/budget/rate limit. Responses contain only error.code/message, not upstream internal exceptions or credentials.

## Typed clients and other languages

There is no need to install another platform SDK or execution engine. Other languages can use standard HTTP/SSE directly or generate clients from OpenAPI. The TypeScript UI already uses `paths` generated by `openapi-typescript` and `openapi-fetch`. Company projects can download `/openapi.json` from their own deployed version, pin its digest and generate types; do not mix another version's contract with the current service.

```sh
npx openapi-typescript@7.13.0 ./ganyx-openapi.json -o ./ganyx-api.d.ts
```

In server-side or trusted Bot integration, read the application Token (not the model API key) from private configuration. The calling application supplies the example variables; do not put secrets in code:

```ts
import createClient from 'openapi-fetch';
import type { paths } from './ganyx-api';

const client = createClient<paths>({
  baseUrl: platformOrigin,
  headers: { Authorization: `Bearer ${applicationToken}` },
});
const { data: run, error, response } = await client.POST('/v1/runs', {
  headers: { 'Idempotency-Key': businessRequestId },
  body: { agent: 'alice/ops', input: { prompt: 'Check service status' }, waitMs: 30000 },
  signal: AbortSignal.timeout(35000),
  redirect: 'error',
});
if (!response.ok || !run) throw new Error(error?.error.code ?? 'request_failed');
// HTTP success is not task success; continue polling queued/running and read safe error codes on failure.
const latest = await client.GET('/v1/runs/{id}', {
  params: { path: { id: run.id } },
  signal: AbortSignal.timeout(5000),
  redirect: 'error',
});
```

The input above is only an example and must conform to the selected Agent's schema. Callers must handle `latest.data.status` according to their business rules and cannot treat the word “success” in text as a terminal state. If POST times out without a receipt, first investigate using the same idempotency key or personal history; do not generate a new key and automatically repeat side effects. Decision costs before admission have no durable exactly-once guarantee.

For SSE in Node, use fetch with a Bearer credential to read the response stream and parse standard SSE frames. Do not substitute native EventSource, which cannot carry custom authentication headers, for application Token identity, and do not put Tokens in queries. Reconnect with the last complete event sequence without submitting a new Run. Cancellation requires an explicit cancel call; disconnecting HTTP does not cancel an accepted task. Browsers use the existing Cookie/CSRF entry point and do not store application Tokens in localStorage.

## Business applications and external sessions

After personal login, use `POST /v1/applications` with `name`, optional `description` and your own `instanceIds`. Paginate with `GET /v1/applications`; read with `GET /v1/applications/{id}` and update with `PUT`. Binding changes revoke old Tokens for the application and cancel associated active executions; changing only the name or description does not revoke them. Specify `applicationId` additionally when using `POST /v1/tokens`; the Agent allowlist can include only bound instances. Two keys can be issued at once for rotation: switch callers first, wait for old executions to finish, then revoke the old key. `GET /v1/tokens?applicationId=…` filters by application.

Give application Tokens only to trusted business backends. The backend must authenticate first and generate a stable, non-private identifier for its logged-in user; it must not allow the browser to specify another user. The application is not an authentication service for external users. Isolation covers platform sessions and execution history; when sharing an instance, external tools, workspaces and their business permissions may still be shared, so configure resources and credentials independently. Application calls must explicitly pass the bound `instanceId` and do not follow changes to the default instance:

```json
{"instanceId":"instance-id","externalUserId":"user-7","externalSessionId":"chat-1","input":{"prompt":"Check progress"},"approvalMode":"interactive"}
```

- External identifiers are 1–128 ASCII letters, digits or `._:@-` and are case-sensitive. An external session is uniquely identified by application, external user and external session ID and fixes its instance. Alternatively pass `externalUserId` and the returned internal `sessionId`; the two session ID forms cannot be supplied together. One-off execution can omit all external identifiers. Idempotency keys are scoped by application and external user and do not change with credential rotation.
- Application Tokens must provide `X-Ganyx-User: user-7` when querying any Run, event, session or artifact with a user, or canceling execution. Without it, only this application's executions without a user match. The identifier is a trusted backend assertion, not an access credential. Existing Tokens without an application continue to access non-application history under their original authorization and cannot borrow new application sessions. Never issue platform Tokens to end users.
- Owners use `GET /v1/activity` to see personal sessions and pending items across sources; pass `applicationId` to see application sessions. `q` exactly matches internal session, external session or external user; `instanceId`, `agentId`, `state=pending|running|failed|completed`, `archived=true` and cursor are supported. `PATCH /v1/sessions/{id}` accepts boolean `archived` to archive or restore application sessions. Active sessions cannot be archived or deleted, and archived sessions cannot be continued. Session management does not allow impersonating an application to write.
- `GET /v1/runs` supports filtering by application, instance, Agent, Run, Session, status, source and start/end milliseconds. Unbound history is not automatically assigned to a new application. Approval continues to require personal login and the original request gate; application Tokens cannot approve. During review, distinguish submission intent, native acceptance and final outcome using event time, actorId, requestId and response.
