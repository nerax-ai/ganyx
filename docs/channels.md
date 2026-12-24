# Channels and personal identity bindings

Generic Webhook, Slack Events API and Gitea repository event adapters all integrate with the existing `InvocationService` and `RunService`; they do not provide a second execution engine. Channels, personal bindings and business Runs have different permissions: creating a channel does not grant access to users' models, instances, history or Run results. Slack has local protocol and UI integration tests but has not been certified in a real workspace. Trusted Workers use a [separate execution entry point](workers.md), not channel identity authorization. Published Agents can explicitly enable bounded child execution, inheriting personal bindings and shared budgets; see [sub-Agents](sub-agents.md). Human approvals are handled only through the user's personal login Run API/UI. Current chat adapters retain the default deny and do not treat chat messages or Bot Tokens as approval.

## Configuration and binding

1. A logged-in user creates a channel under Integration → Channels and Personal Bindings. `POST /v1/channels` accepts `name` and a `signingSecret` of at least 32 characters; a cryptographically secure random secret is recommended. The secret is encrypted at rest and not returned by management APIs. There can be at most 20 channels, managed by their creators.
2. A user selects their own instance and submits `{ channelId, instanceId }` via `POST /v1/channel-pairings`. The response contains a one-time `code` and `expiresAt`: valid for 10 minutes, with only a digest stored in the database and at most five unused codes per person. Instance and dependent permissions are rechecked during binding and execution; the channel creator's identity is not borrowed.
3. A trusted external service sends a signed `pair` event with the binding code. Do not reveal it in a public group. The sending service holds the signing secret and must be trusted by the user: it can assert external identities for the channel, and signature verification cannot prove that the service has not impersonated a chat account.
4. `GET /v1/channel-bindings` lists the user's own bindings; `DELETE /v1/channel-bindings/{id}` revokes one. Each binding reuses an existing restricted 30-day application Token allowing Run permissions only for the corresponding Agent. It is stored encrypted and not returned to the external sender. Revocation through Token management also takes effect. After expiry, bind again; the Token is not silently renewed and another person's permissions are not borrowed.

All management APIs still require a logged-in identity; neither application Tokens nor Webhook signatures can manage channels. Cookie mutations still require same-origin and CSRF checks. Lists use existing `limit/cursor` pagination; channel creators cannot see other users' binding lists.

## Raw-body signature verification

The external endpoint is `POST /webhooks/channels/{channelId}`. It does not require browser login but must use its own channel signature:

```text
x-ganyx-timestamp: <Unix seconds>
x-ganyx-signature: sha256=<lowercase hexadecimal HMAC-SHA256>
```

The HMAC input is `timestamp + "." + raw JSON request body`, using `signingSecret` as the key. Sign the final UTF-8 bytes sent; changing whitespace or order or reserializing invalidates the signature. Clock skew is limited to five minutes and comparison is constant-time; the request body is limited to 64 KiB. The HTTP endpoint first limits size and verifies the raw bytes, then strictly decodes UTF-8 and parses JSON; signed but invalid UTF-8 is still rejected. Cookie or Bearer authentication cannot replace the signature.

The body associated with the same event ID must remain unchanged. Retries may update the timestamp and signature but not the body. Example events:

```json
{"id":"bind-1","type":"pair","actor":"user-7","conversation":"room-2","code":"gp_one-time-binding-code"}
```

```json
{"id":"message-1","type":"message","actor":"user-7","conversation":"room-2","input":"Check service status"}
```

```json
{"id":"reset-1","type":"reset","actor":"user-7","conversation":"room-2"}
```

`input` supports bounded JSON but must still conform to the bound Agent's input schema. External events cannot override owner, instance, model or permissions. `actor` and `conversation` come from the trusted sending service; Sessions are isolated for different users in a group and different chats for the same user. Rebinding replaces the old binding and revokes its authorization. `reset` makes subsequent messages start a new session only; it does not cancel Runs already executing.

Success returns 202 and `{ disposition }`; message events also return `runId/sessionId`. This is an admission receipt, not proof of model success, and contains no model result. Users access the unified Run query/SSE/cancel APIs with their own restricted credentials; the channel signature itself cannot read results. Ordinary channel administrators cannot therefore query other users' Runs.

## Concurrency, revocation and retries

- The same event ID and raw body reuse one receipt without executing again; a different raw body returns `409 webhook_event_conflict`, including when two requests arrive concurrently. The Inbox stores only a digest of the original body, binding/session references and receipt or error, without duplicating input or binding codes.
- The same external identity receives `409 channel_busy` while admission has not yet been recorded. No second Session is created, later events are not swallowed, and there is no automatic queue; the sender can retry later with the same body and ID. Different identities are admitted independently. During execution, the sole Run service continues to decide conflicts for the same Session.
- An event recorded as rejected does not automatically retry side effects; subsequent requests return `409 webhook_event_rejected` and require an explicit resend with a new ID. Clients must distinguish admission conflicts from accepted receipts instead of blindly retrying every non-2xx response.
- After a crash, an event without a recorded receipt can reuse only an idempotency record still present in the Run service. If the result is uncertain or original Run history has been deleted, it returns `409 webhook_event_interrupted` instead of re-executing to guess whether side effects occurred.
- Revoking a binding or corresponding Token blocks future messages and cancels related active Runs. Disabling a channel or rotating its signing secret cancels work associated with that channel but does not affect independent API calls. Re-enabling does not restore old executions; after rotation the sender must sign again.
- Shutdown first stops new channel admission and waits for admitted requests, then closes the existing execution service. Restart retains bindings and Inbox; Runs retain the existing semantics of explicit interruption without transparent recovery. Replaying a successful pair receipt only confirms history and does not restore revoked authorization.

The current deployment supports only one service process managing the same SQLite database; short-lived admission locks are not a distributed queue or Worker lease. Configure ingress rate limiting and HTTPS on the reverse proxy. Signatures and revocation cannot retract external side effects already issued.

## Slack setup and use

Under Integration → Channels and Personal Bindings select Slack and supply a channel name, the app's Signing Secret, workspace ID, Bot user ID and Bot User OAuth Token. The signing secret and Token are encrypted; management responses contain only the workspace and Bot user IDs. Channel type, workspace and Bot user cannot be changed in place; create a new channel to avoid interpreting old chat identities as another account. The Token can be rotated separately; like signing-secret rotation, this stops related active executions and prevents pending replies under the old configuration from being sent.

Configure the Slack app with:

- Event Subscriptions Request URL: `https://<platform-origin>/webhooks/slack/{channelId}` as shown on the page.
- Bot Events: `message.im` and `app_mention`.
- Bot Token Scopes: `chat:write`, `im:history` and `app_mentions:read`, and install the app in the relevant workspace. Verify the Token, signing secret and both IDs belong to the same installation. There is currently no OAuth installation wizard or automatic configuration inference.

The endpoint verifies HMAC-SHA256 using Slack's `x-slack-request-timestamp` and `x-slack-signature` over `v0:<timestamp>:<raw request bytes>` with a five-minute window; this is not the generic endpoint's signature format. URL verification is also signed. The workspace is checked against the fixed configuration. The adapter ignores the Bot itself, other Bots, message edit/delete subtypes and unsupported events. Group chats accept only explicit `@` mentions of the current Bot; ordinary group messages do not automatically invoke the model.

The user first generates a personal binding code on the platform and then sends the Bot plain text:

```text
pair gp_one-time-binding-code
Check service status
json {"prompt":"Check service status"}
new
```

Ordinary tasks use the same concise input as the UI and become `{ "prompt": "message text" }`. Custom input is passed unchanged as `json <JSON>` and still validated against the Agent's inputSchema; fields are not guessed and constraints are not relaxed. For a raw string send `json "string"`. `pair`, `new` and `json` are this adapter's message conventions, not Slack slash commands or a new Agent/Plugin protocol.

A DM's main conversation and individual threads are isolated; group chats are isolated by thread and always by external user. The first message to the Bot in a group establishes a thread rooted at that message; binding and subsequent conversation must happen in the same thread, with each participant using their own binding code. **Bot replies are visible to group members**; internal permissions do not make the chat product a private channel. DM is recommended by default; do not share sensitive tasks in chats without permission. Binding codes are not sent to the model or echoed in Bot replies, but the sender must still trust Slack and the channel administrator.

Slack requests return 200 immediately after admission without waiting for the model. The adapter sends only final redacted text to the original chat/thread; thinking, tool details, secrets and full history are not sent. Replies over 3500 characters are truncated with a prompt to view them on the platform; other Run APIs continue to provide the complete result. Binding and reset also send short confirmations. Failed Runs return their actual state and safe error code, not false success.

## Reply status and recovery boundaries

Slack's outbound reply table stores only event references, target chat, configuration digest and send status, without copying model results, input or binding codes. Model execution still has only the original Run scheduler; the outbound table is not a second task queue. At most 256 replies can be pending/sending, with at most eight bounded sends at once. Insufficient capacity is rejected before calling the model, and retries do not lose accepted replies. Sending uses the fixed Slack API and existing DNS/IP-pinned network policy; user-specified callback URLs and redirects are not accepted.

Binding, Token, instance authorization and channel configuration are rechecked before sending; unsent results are skipped after revocation. Each message attempts at most one external write. A disconnect, crash or abnormal response can mean Slack accepted the message without platform confirmation; status becomes `uncertain` and it is not automatically resent. Explicit API rejection/rate limiting is recorded as `failed` and likewise not automatically retried; there is currently no manual resend button. Platform revocation cannot retract messages already sent externally.

The personal binding list displays recent reply status and safe error codes. `pending` continues observing the original Run after restart; records previously `sending` become `uncertain`. Restart does not rerun the model or equate a Slack receipt or successful send with business-task success. The application still supports only one service process per SQLite database; distributed exactly-once, all Slack events, file uploads, Socket Mode and compatibility with other chat products are not promised.

Platform shutdown cleans up Slack ingestion, channels, invocation services, Runs, the extension host, identity and the database in that order. A failed step does not prevent later cleanup; the original or aggregate error is reported at the end. Concurrent or repeated shutdowns reuse the same cleanup and do not report cleanup failure as success.

## Gitea raw repository events

Select a Gitea channel and configure an exact `origin` (for example `https://git.example.com`, without path/query), numeric repository ID, full `owner/repo` name, event types and optional action filters. Origin, repository and filters cannot be changed in place; create a new channel to adjust them. Internal origins still require explicit deployer authorization. The current implementation uses `/api/v1/user` under the root path and does not support Gitea deployed under a URL subpath.

Create a Gitea-type Webhook in the specified repository using the displayed `/webhooks/gitea/{channelId}`, `application/json` and the channel signing secret. The platform first verifies HMAC-SHA256 over the complete original bytes using `x-gitea-signature`, then parses bounded UTF-8 JSON and checks repository.id/full_name and sender.id. The maximum is 65536 bytes. Cookies, Bearer credentials or another product's signature headers cannot replace this signature.

Each user creates their own tool connection with an origin exactly matching the channel, authenticated with `authorization: token <personal-token>`. Under personal bindings select Gitea, the user's own instance and tool connection. `POST /v1/channels/{id}/gitea-binding` accepts only `{instanceId,connectionId}` and verifies the numeric account through `/api/v1/user` with pinned IP and no redirects. It does not accept manually entered accounts, send the Token to the model or use the channel author's credentials. Connection and channel are rechecked after the network request; failure, revocation, rotation or shutdown does not establish a new binding. Do not send binding codes or Tokens in repository comments/issues. Binding is a separate application authorization lasting at most 30 days and is revoked under Personal Bindings; rotating the identity-verification connection does not revoke an existing channel grant.

Signed events use only the personal instance corresponding to the verified sender.id. The Agent receives `{event: <x-gitea-event>, payload: <original Gitea JSON>}`, still subject to inputSchema validation. Every event creates an independent Session, without mixing history across PRs/issues. There is no new code-business router or review/fixbug privilege; ordinary Agent definitions interpret inputs. Writes are denied by default and human approval is not automatically enabled. Older examples accepting only `{pullRequest}` / `{issue}` cannot directly receive event packages; an ordinary application definition must read the payload while retaining the same tools and permissions.

**Gitea does not sign the delivery ID, event header or timestamp.** The SHA-256 of the raw body is therefore the stable event ID; changing the delivery header cannot replay it, and the same raw body reuses the receipt after restart. Using the same raw body with another selected event type causes a conflict. Two legitimate events with identical bytes also execute only once; there is no authenticated “five-minute freshness.” Event/action filters are routing conveniences, not authorization boundaries; someone holding a signed request may alter unsigned headers. Agents must treat the event package and headers as data, check actual repository state before writing and obey separate approval. Gitea administrators and signing-secret holders are inside the channel trust boundary.

Success returns 202: `{disposition:"accepted",runId,sessionId}` or `{disposition:"ignored"}`, not a model result. It does not automatically comment or notify. Results, cancellation, history and revocation remain available through personal APIs/UI. Selected events with the basic repository/sender shape are supported, but not all Gitea versions and event variants are certified; system events without a valid sender are rejected. Unselected event/actions do not call the model. Senders explicitly retry short-term admission conflicts for the same identity; no unbounded queue is provided.

## Verification boundaries

`channels.test.ts` covers cross-user model/history isolation, single-use and expiry of binding codes, concurrent deduplication/conflicts, reset, revocation, restart and encrypted storage. `channel-api.test.ts` uses actual Hono routes and a Node HTTP port to cover raw-body signatures, expired/oversized/invalid requests, generated contracts, Cookie/CSRF and application Token rejection.

`slack.test.ts` verifies real v0 byte signatures, workspace and Bot filtering, personal model execution, deduplication, group isolation, JSON inputs, quick receipts, outbound capacity, revocation/rotation, restart and no retries for uncertain sends. Outbound uses a real local HTTP port rather than mock fetch.

The UI management flow is verified by Playwright CLI. Generic and Slack Webhooks separately send real signed protocol requests rather than pretending page buttons triggered them. The Slack UI flow also verifies that final text from an actual Cortx Run is sent to a local Slack protocol service. Both the upstream model and Slack use local protocol fixtures; this is neither real chat-workspace certification nor external model performance acceptance.

`gitea.test.ts` uses a real local identity HTTP service to cover personal binding, raw-body signature verification, delivery-header tampering, repository matching, cross-user/permission negative cases, concurrent deduplication, independent sessions, restart, redirects/response size, credential/configuration rotation and cancellation on shutdown. The browser configures the channel, verifies a personal connection and executes a raw event through real Cortx/Synax; this remains a local Gitea protocol fixture, not external deployment certification.
