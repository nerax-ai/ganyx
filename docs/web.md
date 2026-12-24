# Web workspace

The page uses React, TypeScript, UnoCSS presetWind3 and Base UI. It consumes server-generated OpenAPI, maintains no separate business model and does not directly access the database or model providers.

## Display language

The sign-in page starts in English. Its language selector changes only the current
sign-in form; it does not update an account. Once signed in, open the account menu
and choose English or Simplified Chinese. This browser remembers the choice per
user. If storage is unavailable the selection lasts for the current view.
Changing the interface language does not translate conversation text, files, model
responses, approval payloads or external tool metadata. Service diagnostics use English.

## Sessions, applications and review

After signing in, open “Sessions”. Navigation is on the left, and the middle groups sessions into pending, in progress, exceptional and recently finished, with status and instance filters. The right side scrolls independently; application sessions show the external user and instance at the top, and “Session information” can be expanded to check IDs. The list has 20 items per page and refreshes every 15 seconds while foregrounded and when visible again. Pending items take priority over ordinary sessions; switching sessions does not cancel a Run. On narrow screens, use “Back to session list”. Personal message drafts remain only in page memory for the current account, up to 50; refresh or sign-out clears them, and they are not stored in persistent browser storage.

A business system binds one or more of its own instances under “Applications → New application” and issues keys by Agent, permission and expiry. During rotation, switch the backend to the new key before revoking the old one. Changing the instance set requires confirmation; saving revokes existing keys for that application and aborts the corresponding executions. History isolation between business systems does not imply isolation of underlying tools, workspaces or business data; configure separate instances and credentials for sensitive workloads. See [API](api.md) for request examples and user boundaries.

Within an application, query exact user or session IDs and filter by instance or status; stop Runs, archive, restore or confirm deletion of sessions. Deletion removes that session's audit events; use archiving if they must be retained. Ordinary sessions initiated through backend integration do not appear in the personal list; requests requiring the user's approval or answer appear both in personal pending items and in the application's review queue. Both entries refer to **the same request**. Before reviewing, check the application, user, tool target, parameters and expiry. The management interface has no entry point for sending messages on a user's behalf.

“Run history” searches by source, status, time and exact ID. Expand an individual Run to check model requests, responses, usage and human handling records. Submitting a decision, acceptance of an interaction and the tool execution result are separate facts; an approval record does not establish execution success.

## Usage flow

1. Sign in to a personal space and create your own model connection under “Connections”, declaring the model capabilities actually supported. The API key is not returned again after saving.
2. Under “Resources”, define HTTP/OpenAPI/MCP tools, import a standard Plugin or select a trusted Extension installed by the deployer. Save and validate first, then publish an immutable version.
3. Under “My agents”, write instructions and input/output schemas, select pinned resource versions and publish the Agent.
4. Under “My instances” in the details, bind your own model and tool connections. An Agent can have multiple instances; each can pin different versions and personal extension configuration.
5. Open an instance session and execute a task. Different sessions can run in parallel; do not submit again while the same session is executing. Text deltas, model-returned thinking summaries, tool parameters/results, structured output and Run facts are available for inspection.

Ordinary text messages, Agent answers and thinking summaries render as Markdown with lists, code blocks and GFM tables. Tool JSON and structured input/results retain their original format. Streaming deltas and text history after refresh use the same rendering component; raw HTML is not executed and remote images in messages are not automatically loaded. Deployer-provided native message renderers can still take over their own messages.

The input area distinguishes a new session from continuing a conversation: Enter sends, Shift+Enter inserts a newline, and confirming a Chinese input method does not trigger sending. “Continue conversation” at the top focuses the input area. “Input options” switches to JSON input and configures decision guidance when policy permits. The draft clears after successful submission and remains on failure. Sending is disabled during execution or history loading and restored after completion, failure or cancellation; the next draft can still be edited during execution. Run facts and structured details appear only when deliberately expanded, not automatically on message submission.

Completed thinking summaries are retained and collapsed by default; only content actually returned by the model is shown. If none is returned, “thinking” is not fabricated. Historical Run events load on demand, and subscriptions to active Runs and expanded history are bounded. An SSE network interruption preserves received content and reconnects with bounded retries using event sequence numbers, without appending duplicate output. Disconnecting a subscription does not cancel the server Run.

When the deployer enables the decision service, users can select “Enable limited decision guidance”, separately enter context permitted for outbound transmission, and consent to the current policy's data destination and separate charges. A business tool/Skill limit of 0 disables narrowing for that category; clarification, delegation and recovery recommendations can be enabled separately, with at least one option enabled. When unavailable, explicitly choose whether to stop or retain the originally authorized resources. “Decision guidance” on the Run card retains actual selections and fallback events and is collapsed by default. This feature requires definition view permission, does not change tool approvals or the instance model, and is not required by default direct invocation. See [API](api.md#optional-runtime-assistance) for details.

Resubmitting the same unconfirmed request retains its idempotency key; after changing the request or receiving success, the next submission uses a new key. This does not replace server idempotency, concurrency, permission and budget checks. The display after cancellation uses the actual terminal state and no longer claims a “live connection”.

“Execution limits → Allow waiting for my human approval and answers” enables native interaction for this Run only and is disabled by default. While waiting, the page clearly shows “Waiting for your approval/answer” with the redacted request and expiry; approval, denial and cancellation are distinct operations. A refresh can reread a still-valid request, and leaving does not automatically approve it. Old buttons disappear after termination, answer submission or cancellation; complete tool parameters remain in tool events. Application Tokens and Bots cannot approve in place of a personal login; see [API](api.md#human-approval-and-answers) for endpoints and invalidation rules.

When a Run generates files, the card displays an [artifact](artifacts.md) list with metadata, on-demand text preview, attachment download and permanent deletion after confirmation. Artifacts remain readable after refresh; HTML/SVG is not executed as active content. Artifacts belong to the runner and are not shared with the Agent.

A personal instance's “Automatic failure notification” can bind a published notification resource and the user's own tool connection. The page states that only fixed failure metadata is sent externally, not task content. The Run card shows notification delivery status and can be refreshed separately; notification failure or uncertainty is not rewritten as Run success. See [business connectors](business-connectors.md) for configuration and single-send semantics.

## Management and sharing

- Agent details combine definition editing, immutable publishing, copying, version inspection, targeted grants, archiving and instance management without introducing a Project/Task tree.
- “Discover” shows only shared Agents the user can view; public visibility or use permission does not imply edit permission. A user with only use permission can still invoke an authorized ID, and can bind using an advanced connection ID when the definition is not readable.
- Resources support editing, validation, publishing, version inspection, rollback as a new version, old-version revocation, enabling/disabling and use grants. Ordinary publishing does not overwrite active work; revocation and deactivation stop related executions.
- Model and tool credentials belong to the user. Tool connections bind to exact origins; multiple MCP services in a Plugin are bound separately, and keys are not written to resource JSON.
- “Connections → Personal environments” manages model-readable notes, tool-specific text configuration and personal connection references. Selection can use resource/connection names; secrets are saved in a separate tool connection form and are not echoed. Instances can select an environment; use a new session after modification or switching. See [personal environments](environments.md) for deactivation, deletion and revocation rules.
- “Access” retains legacy direct-connection Tokens, displayed only once at creation. Tokens can be restricted by Agent, permission and expiry and revoked; calls still use unified `/v1/runs`.
- “Access → Channels and personal bindings” manages generic Webhook or Slack channels, generates short-lived binding codes displayed only once, and views or revokes personal chat identities and recent reply status. Channel creators do not thereby gain user history. Slack credentials are write-only and not returned; see [channels](channels.md) for group reply visibility and protocol boundaries.

Advanced JSON and guided forms are two editing modes for the same configuration, not independent states. Invalid JSON or configuration that violates the contract prevents saving. Plugin options come from server-side native inspection; Extension options come from the installed catalog. The browser does not invent another parsing or installation protocol.

## Native Extensions

The instance host directly reuses `@cortx/client/web-extension`, supporting native view, panel, settings, message, tool and command. Tool results associate tool names by native toolCallId, and message and tool rendering preserve native event shapes.

Saving configuration modifies only the current user's instance. After the host generation changes, reacquire the catalog and reconnect; other users and shared resource versions remain unchanged. Session contributions mount only on the currently selected session; native scopes are released on switching, revocation, uninstall or leaving the page.

Same-origin Web code is reviewed by the deployer and is not sandboxed. Ordinary users cannot grant themselves host execution rights by uploading resources, selecting contributions or editing JSON. Hook, MCP, network destination and code admission remain subject to server validation.

## Local operation and verification

See [development](development.md) for environment, master key and public origin requirements. The frontend defaults to port 5180 and accesses `/v1`, `/health` and `/openapi.json` on port 3090 through Vite's same-origin proxy; set `GANYX_API_ORIGIN` to use another independent backend.

```sh
npm run dev:server
npm run dev:web
npm run api:types
npm run test:web
npm run test:browser
npm run typecheck
npm run build
```

`test:web` verifies transport, session generation changes, SSE, configuration editing and presentation logic. `test:browser` uses Playwright CLI to start temporary Hono/Cortx/Synax/SQLite services and Vite on dynamic ports and stops its own processes afterwards. The environment needs a Chromium available to Playwright; existing applications and development databases are not reused.

The browser uses local model protocol services and synthetic credentials, does not read existing operations Agent configuration and does not call paid models. HTTP tools must carry the correct user-bound credentials and return real responses. Tests enumerate operationId from the current OpenAPI and require a successful HTTP response triggered by a real page for every operation. They also verify two-user data isolation, stream reconnection after network interruption, cancellation, history, native hosts, keyboard navigation and narrow-screen navigation. This coverage does not establish acceptance of every parameter combination, security certification or external real-model quality.

Screenshots, failure snapshots and results are kept in the temporary directory printed by the command, not added to the source repository. Run pages load on demand; management pages do not need to download native browser host code in advance.

## Full platform scope not yet delivered

The definition editor can explicitly enable [bounded native sub-agents](sub-agents.md) and set per-Run call and concurrency limits. The Run page groups child execution status, output and actual events; the parent Run waits for and summarizes background executions and does not claim success merely because the main answer appeared.

Trusted Workers, fixed CLI and optional Actions are selected through ordinary Extension tools, without exposing infrastructure tokens or command upload in the browser. See [controlled execution](controlled-execution.md) for actual supported and rejected cases and real Linux/Docker verification boundaries. [Code Agent examples](code-agents.md), [decision comparison tools](decision-benchmark.md) and [deployment recovery](deployment.md) have local combined verification, which is not external performance or production certification. A real Slack workspace, external model/decision performance and final delivery remain subject to acceptance; compatibility with all chat products or all Actions is not claimed. Writes without interactive mode remain explicitly denied; there is no unlimited permission switch.
