# Resources and tools

The platform manages resource publication and authorization, Cortx executes tools, and Nerax manages native contribution lifecycles. No separate SkillPack, AgentSpec, or tool execution engine is defined. The current implementation supports HTTP, OpenAPI, remote MCP, deployer-provided trusted native Extensions, and standard Plugin Skills, Commands, Agent roles, multiple remote MCP services, and deployer-approved native command Hooks. Trusted Extensions support incremental hot loading of new code versions and instance-level Web, command, and workspace hosts. Management pages and the native browser host are connected and browser-verified; this does not establish a complete platform or compatibility with every ecosystem.

## Management and usage

### Which tool should I choose?

- Existing business HTTP API: select HTTP Tool and enter its address, method, and parameter Schema. One service can provide multiple tools without a separate service per tool.
- Existing OpenAPI or MCP service: select the corresponding type and explicitly select allowed operations/tools.
- To write functions directly without another HTTP service, the deployer defines a code tool with `defineCodeTool()` and installs it using `GANYX_EXTENSION_MODULE`. It runs in the Ganyx backend process; see Trusted native Extensions below.
- If users/environments need their own credentials, declare a connection type with `defineConnectedTool()` and use personal environment bindings; do not put secrets in resource or instance JSON. See [environments and secure tool connections](environments.md) for complete configuration and optional K8s tools.
- Declare tool names, parameter descriptions, and risk warnings in the Extension for generic display; see [tool presentation declarations](tool-presentation.md).
- For Agent resources such as Skills, Commands, and Hooks, import a Standard Agent Plugin; do not confuse it with host-code Extensions.

After code installation, use **Resources → New → Trusted Code Extension → select installed version and contributions → Create → Validate → Publish**. Then select the published resource version in the **Agent definition**, publish the Agent, and use that version in your instance. Saving a resource draft alone does not automatically give the Agent tools. Page configuration does not execute arbitrary JS; users without deployment permissions can use approved published resources or ask the deployer to review and install code.

HTTP and code tools are alternative integration methods, not mandatory layers. The current K8s trial reuses an existing read-only client over HTTP; that is the trial wiring, not a platform requirement.

### Publication and binding

1. `POST /v1/resources` creates a private draft; `PATCH /v1/resources/{id}` edits it. Configuration must validate, and credentials must not be written into resource definitions.
2. `POST /v1/resources/{id}/validate` returns compiled tool names. `POST /v1/resources/{id}/publish` publishes an immutable `private` or `public` version.
3. The Agent’s `definition.resources` selects `{ id, revision }`, not latest. Resource and Agent authors may differ, but dependency use permissions are required both when creating/publishing and when using them.
4. When authentication is required, users create their own credentials with `POST /v1/tool-connections` and bind them using instance `resourceBindings: { [resourceId]: connectionId }`. Sharing an Agent does not share connections, secrets, or run history.
5. `POST /v1/runs` remains the unified invocation entry point. A Run records resource and credential versions, not decrypted values.

Resource lists support `scope=mine|discover` and cursor pagination. Use `PUT /v1/resources/{id}/grants` with `{ userId, allowed }` for grants; only the author can manage them. After publication, authorized users see published content only, not unpublished changes. List/read versions at `/revisions` and `/revisions/{revision}`.

Ordinary publication does not alter running work. `POST /rollback` accepts an old revision and creates a new version without overwriting history. Disabling a resource, revoking a specific version (`POST /revisions/{revision}/revoke`), revoking usage, or rotating tool credentials blocks later calls and cancels related Runs without affecting unrelated users. Already-sent external requests or side effects cannot be recalled.

Built-in `@ganyx-artifacts/storage` provides the optional `save_artifact` text tool through the same trusted Extension catalog. Publish the resource and explicitly select it in the Agent; writes are denied by default and interactive Runs still require the owner’s approval for each request. It reuses Cortx artifact storage, not a new Plugin distribution format. See [run artifacts](artifacts.md) for configuration, API, Worker uploads, and limits.

## HTTP configuration

Example resource creation request:

```json
{
  "name": "service-status",
  "spec": {
    "kind": "http",
    "name": "service_status",
    "description": "Read service status",
    "baseURL": "https://service.example/api",
    "path": "status",
    "method": "GET",
    "credentialRequired": true,
    "inputSchema": {
      "type": "object",
      "properties": { "namespace": { "type": "string" } },
      "required": ["namespace"],
      "additionalProperties": false
    }
  }
}
```

GET inputs become query parameters and accept only simple values and arrays of simple values. Other methods use a JSON body and cannot be declared `read`. Destination and method are fixed by the published configuration; models cannot supply arbitrary URLs. Default timeout is 10 seconds and response limit 128KB, configurable up to 60 seconds and 1MB respectively. `outputSchema` and `response: json|text` can be specified.

## OpenAPI configuration

`kind: openapi` accepts `name`, an explicit `baseURL`, JSON `document`, and nonempty `operations: [{ operationId, name? }]`. The following OpenAPI 3.0.x / 3.1.x subset is supported, not all OpenAPI documents. Documents are not downloaded automatically by URL and `servers` grants no network permission; the explicit baseURL is always used.

Each selected operation becomes a native tool. The default tool name combines resource name and normalized operationId, e.g. `service_get_status`; use selection.name to rename it explicitly. Conflicting or overlong names are rejected, not silently overwritten. Tool input is organized by location:

```json
{
  "path": { "service": "gateway" },
  "query": { "tags": ["dev", "ops"] },
  "body": { "status": "ready" }
}
```

Only fields declared by the operation appear: GET does not allow body, and a JSON request body goes in body. Supported features include simple-type path parameters, simple-value/array query parameters (form/explode), local non-cyclic `#/components/...` references, JSON/text success responses, and empty responses. The response schema is selected by actual success status; undeclared success statuses, invalid inputs/outputs, and unknown parameters are rejected. GET defaults to read, other methods to write, and DELETE to destructive.

External/circular references, callbacks, header/cookie business parameters, query/cookie authentication, OAuth flows, complex parameter serialization, multipart, arbitrary content negotiation, and unsupported JSON Schema keywords are not supported. Schema uses the same bounded draft-07 subset as Agents; references are expanded after compilation, and regular expressions and recursive references cannot enter the validator. Unsupported features return explicit errors instead of ignoring constraints and continuing. Use a future dedicated connector for these protocols rather than hiding credentials in ordinary tool parameters.

## TypeScript authoring entry points

Server source `resource-authoring.ts` provides `defineHttpTool()`, `defineOpenApiTools()`, `defineMcpTools()`, and `defineAgentPlugin()`. They omit kind and return the same canonical configuration as the API. They are not another resource protocol or an entry point for arbitrary users to upload executable JS; no standalone SDK has been released yet. Resource creation, editing, and validation are asynchronous; semantic validation of raw Plugins invokes the Cortx parser rather than only checking configuration shape.

For common [Gitea and Webhook notifications](business-connectors.md), `defineGiteaTools()` / `defineWebhookNotification()` in `connectors.ts` generate the same OpenAPI configuration. Publication, credentials, and approvals still follow the process above; no new resource type or executor is added.

## Trusted native Extensions

Deployers can provide ordinary `CortxPlugin` objects via `createPlatform({ extensions: [...] })`, or set `GANYX_EXTENSION_MODULE=/absolute/path/extensions.mjs` to load a local module’s `export default [...]`. The built Node service needs no TypeScript loader; compile TypeScript modules before deployment. Remote URLs, paths in HTTP requests, and automatic user-directory scans are not code-loading entry points. Ordinary users cannot install deployment code, and there is no HTTP reload API.

Common code tools can use shorthand in the build output, which still produces a native CortxPlugin:

```js
// extensions.mjs in the project root
import { defineCodeTool } from './dist/apps/server/src/resource-authoring.js';

export default [defineCodeTool({
  pluginId: '@example/status', version: '1.0.0', name: 'status',
  description: 'Read business status', sideEffects: 'read',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async execute() { return { success: true, output: { status: 'healthy' } }; },
})];
```

Shorthand without `sideEffects` defaults to write and does not automatically receive execution authorization. Authors of complex plugins can use Cortx native APIs directly without rewriting existing plugins through shorthand.

After saving the module above, build the project and have the deployer start the service:

```sh
npm run build
GANYX_EXTENSION_MODULE=/absolute/path/to/ganyx/extensions.mjs npm start
```

Other environment configuration, including database and master key, continues to follow the deployment guide. `sideEffects: 'read'` is a permission declaration by trusted code, not a sandbox that confines arbitrary code to read-only. Tools requiring enforced read-only behavior must also rely on actual credentials, parameter allowlists, and underlying access controls.

Authenticated `GET /v1/extensions` returns deployed exact versions and schemas for optional host-supported contributions, not setup or executable functions. Application tokens cannot access management endpoints. Users reference deployer code through the existing resource API without submitting code:

```json
{
  "name": "business-status",
  "spec": {
    "kind": "extension", "pluginId": "@example/status", "version": "1.0.0",
    "configuration": {}, "contributions": [{ "use": "@example/status/status", "options": {} }]
  }
}
```

`defineExtensionResource()` generates the same configuration. Resource drafts, publication, rollback, and revocation reuse the unified resource service; normal configuration publication does not change active Runs. Unknown versions, cross-plugin references, invalid configuration, and secret fields are rejected; resources or tool connections cannot self-authorize native code. An Agent cannot reference the same native plugin more than once, including different versions; combine its contribution selections.

Five contribution types can currently be mounted: `agent.tool`, `agent.systemTransform`, `agent.messagesTransform`, `agent.eventObserver`, and `agent.lifecycle`. Each Run registers the complete selected set before Nerax native dependency activation, independent of resource order; pure service providers can use empty contributions. Services and events compose only between trusted plugins explicitly selected in the same Run; storage, secrets, and cleanup scopes are not shared across Runs. This isolates lifecycles, not security: trusted setup and tool code retain service-process OS permissions, require deployer review, and are unsuitable for untrusted multi-tenant code.

Runtime tool names for native contributions are determined by factories, so the static validate tools array may be empty; Cortx checks name conflicts during actual composition. `web.extension`, `runtime.command`, and `runtime.workspaceProvider` are assembled separately by the instance host, not treated as Agent contributions or model tools. This entry point grants no internal platform services and does not let ordinary users upload scripts or UI for execution.

### Instance Web, commands, and workspaces

Authenticated users obtain `{ id, basePath, directory }` from `GET /v1/instances/{id}/ui`. The directory uses the Cortx native contract; directory, command, asset, and event requests must use the current basePath. Hosts are isolated by owner/instance. Binding or configuration changes create a new hostId and old addresses return 409; do not save or reuse handles across instances. Ordinary publication retains pinned hosts; revocation stops related commands and subscriptions. Inactive hosts are evicted by LRU and can be reacquired; hosts executing work or with subscriptions are not evicted.

- `GET {basePath}`: native directory.
- `GET {basePath}/events`: native directory invalidation notifications, not model output. Disable interaction after disconnection and reacquire the instance host when bindings change; the server periodically rechecks login status. At most 8 subscriptions per user and 128 total.
- `POST {basePath}/commands`: `{ reference, generation, args }` executes a native command and returns 204 on success without calling a model; commands have independent cancellation and a 30-second deadline.
- `GET {basePath}/assets/...`: serves only reviewed assets in the directory, verifying owner, contribution, generation, digest, and actual file hash; does not expose deployer file paths.
- `POST {basePath}/configure`: native UI configuration writeback, described below.

Web code requires additional deployer review. Export `webAssets` in the local Extension module, or provide the same declaration through `createPlatform({ extensionAssets })`:

```js
export const webAssets = [{
  pluginId: '@example/status', version: '1.0.0', reference: '@example/status/web',
  root: './assets', // Relative to this module directory
  files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript', sha256: '64-character lowercase SHA256 of the reviewed file' }],
}];
```

Replace the example digest with the real value. Review declarations for the same code version and contribution cannot be overwritten. SIGHUP validates the whole batch of code and reviews and does not install a valid prefix on failure. New reviews refresh only hosts that actually select them. Unreviewed Web contributions or files with mismatched bytes do not appear in the executable directory. Reviewed code is still trusted same-origin code, not a browser sandbox. Do not approve low-trust code.

Workspaces use `platform.extensionHosts.withWorkspace(owner, instanceId, hostId, reference, operation)` as the trusted adapter entry point, reusing Cortx native workspace boundary, options, signal, and cleanup. There is no generic HTTP execution entry point for arbitrary paths or user code. Each operation adapter must construct and validate its own request context.

### Personal instance configuration

A resource’s published `spec.configuration` is the shared default. Users supply complete non-secret configuration overrides through instance `extensionConfigurations`:

```json
{
  "extensionConfigurations": {
    "resource-id": { "revision": 1, "configuration": { "label": "Personal settings" } }
  }
}
```

Use the same field when creating or PATCHing an instance. Only native Extensions selected by the current Agent are allowed; their native manifest.config validates configuration, rejecting unknown fields, secret fields, and mismatched resource versions. Configuration replaces the whole object without implicitly merging old personal values; remove an override to restore the shared default. When binding a new resource version, explicitly clear or resubmit the personal configuration for that version; old configuration is not migrated automatically. Shared resources, other users’ instances, and immutable published versions are not modified.

Native UI `configure()` requests `{ type: 'plugin.configure', pluginId, configuration }` with `X-Cortx-UI-Contribution` and `X-Cortx-UI-Generation`. The server verifies the current hostId, reviewed and selected Web contribution and its generation, restricts writes to that contribution’s own pluginId, writes the same instance field, and returns `{ ok: true }` on success. Cookie requests still need same-origin and CSRF. After success, the old host is invalid; the page must reacquire `/v1/instances/{id}/ui` and rebuild the browser host rather than continue with the old basePath.

Personal configuration persists in SQLite. A new Run pins effective configuration in its resource snapshot. Instance changes do not change or cancel admitted Runs, whose permission rechecks still use the original configuration; resource/version revocation still cancels related work. This is not another registry or in-memory configuration authority.

### Native code version hot loading

An embedded host can call `platform.extensions.install([newVersionPlugin])`. After configuring the local entry point above, a deployer can send `SIGHUP` to a standalone Node service to reread the entry and atomically add new versions without restarting HTTP. The whole batch is validated before installation; failure retains the original catalog, and Plugin setup is not executed. Repeated references to the original definition are retained idempotently, but changes to manifest or setup for the same pluginId/version reject the entire batch and require a new version.

Use a separate module file for each version, never rewritten after release; the entry point only combines them. For example, import only v1 initially, then change the entry on update to:

```js
import v1 from './releases/status-v1.mjs';
import v2 from './releases/status-v2.mjs';
export default [...v1, ...v2];
```

The files export native Plugin arrays at versions `1.0.0` and `2.0.0`, respectively; dependencies must also use immutable release paths. The entry is reimported by content hash. Version modules use Node’s native module cache; random query parameters are not used to recursively refresh dependencies. Do not inline old setup again in the same entry or overwrite old dependency files and expect cache invalidation. Module top level only defines code; resources and Effects are created in native setup/scope. Top-level code is still trusted deployer code and is not protected by a platform sandbox.

Loading new code does not automatically rewrite resource, Agent, or instance versions; existing Runs retain their exact versions. Users publish resources and Agents referencing new code through the normal process, then select the new version to execute. Publication, rollback, disabling, and revocation still use only the unified resource service, without another hot-update state machine.

The catalog retains at most 128 loaded exact versions. Omitting old versions does not secretly unload or revoke them. To block use, revoke the resource version or permission; active Runs are canceled and cleaned up under existing rules. Node cannot reliably clear the native ESM cache; reclaiming old module memory requires draining and restarting. Incremental code loading is not arbitrary module unloading. `SIGHUP` applies to operating systems that support it; Windows hosts can use embedded installation. Hook approval digests and other environment policies are still read at startup; this entry point does not reload the master key, network policy, or approval list.

## MCP configuration

The same resource lifecycle accepts the following configuration, without a separate installation ledger or another Agent Loop:

```json
{
  "kind": "mcp",
  "name": "ops",
  "baseURL": "https://ops.example/mcp",
  "transport": "http",
  "tools": [{ "wireName": "status", "name": "service_status" }],
  "credentialRequired": true
}
```

The official SDK’s Streamable HTTP and legacy SSE (transport sse) are supported; prefer http. Tools must be explicitly selected. wireName is the remote RPC name; name is the model-visible alias, defaulting to the resource name plus normalized tool name. Duplicate, conflicting, or invalid names are rejected without silent overwrite. Publication validates static configuration only and does not probe the remote with user credentials. At execution time, connections and all selected tools are checked for readiness before the model request; missing or unsafe tools fail explicitly.

Users still bind tool credentials independently through tool connections. The host creates a temporary native Plugin installation scope per Run and reuses Cortx parsing, installation, activation, and tool invocation. At the end it closes connections before deleting the temporary scope. It does not execute stdio, shell, env, embedded headers, or user-uploaded code. The SDK handles protocol and sessions; the platform controls bounded network I/O with DNS pinning, same-origin enforcement, and no redirects, including SSE advertised endpoints and HTTP DELETE.

All remote tools default to write; **readOnlyHint grants no permissions**. After reviewing remote business semantics, deployers can declare exact endpoints and read-only-allowed wireNames with GANYX_MCP_READ_TOOLS, for example `{"https://ops.example/mcp":["status"]}`. This is deployment configuration, not an authorization field submitted by an Agent, resource, or Run. There is currently no human approval channel; unreviewed tools are rejected by native deny policy without sending tool RPCs. The model may receive the tool error and answer.

timeoutMs ranges from 100–10000 milliseconds, default 10000, and bounds each HTTP request and POST response; Cortx separately bounds activation and RPC. Established GET notification streams are managed by the Run scope. maxResponseBytes ranges from 256–1000000, default 128000, and bounds cumulative bytes per response stream. Remote input and output Schemas must satisfy the platform’s bounded subset before native/SDK compilation and cannot contain regular expressions or references. The SDK precompiles output Schemas for every advertised tool, so output admission also covers unselected tools. Timeout, oversized responses, and legacy SSE disconnection close the failed connection; pending RPCs are not repeated and execution does not silently continue after losing selected tools. Normal cancellation of an unneeded response body is not a connection failure. Known bound credentials are redacted before tool results enter the model and persisted events; already-sent remote side effects cannot be recalled.

## Standard Plugin file import

`POST /v1/plugins/inspect` accepts `{ files: { "relative-path": "original UTF-8 text" } }` and returns names, formats, resource IDs, relative paths, admission status, and compatibility diagnostics parsed natively by Cortx. It supports `plugin.json`, `.codex-plugin/plugin.json`, and `.claude-plugin/plugin.json`; manifest, Markdown frontmatter, and resource names are not rewritten, and no separate parser is introduced. files is only an HTTP directory upload mechanism, not a new Plugin distribution protocol.

At most 256 files are accepted, each at most 128000 characters, with at most 512000 bytes for the encoded file map. Only ordinary UTF-8 files are accepted. Absolute paths, path traversal, backslashes, and directories/files such as `.git`, `node_modules`, and `.env` are rejected. Parse failures leave no partial resources and expose no temporary absolute paths. There is no platform Git pull entry point or binary attachment upload yet; arbitrary repositories are not claimed to be one-click installable.

Create a resource with the existing `POST /v1/resources` using the actual resource IDs returned by inspect, for example:

```json
{
  "name": "ops-prompts",
  "spec": {
    "kind": "plugin",
    "name": "ops",
    "files": {
      ".claude-plugin/plugin.json": "{\"name\":\"ops\",\"version\":\"1.0.0\"}",
      "skills/diagnose/SKILL.md": "---\ndescription: Diagnose a service\n---\nDiagnose $ARGUMENTS without making changes."
    },
    "selection": ["ops:skill:diagnose"]
  }
}
```

`spec.name` must match the original manifest name. After publishing via `/v1/resources/{id}/publish`, reference the pinned id/revision in Agent resources; optionally specify selection to narrow the IDs allowed by that version. If omitted, the published selection applies; it cannot expand to other resources or be rewritten through Run parameters. Multiple Agents can independently narrow the same Plugin without modifying shared installation or published content. An Agent cannot repeat a Plugin namespace, and business tools cannot have the same name as native skill tools.

Skill model-on-demand loading and user invocation use existing Cortx semantics. String input may use `/ops:skill:diagnose gateway` or `/ops:command:check gateway`, with native expansion of `$ARGUMENTS`; `disable-model-invocation` and `user-invocable` are preserved. Ordinary script files are resource data and are not executed just because Skill text requests them.

To import an Agent role, include its ID in selection and specify the same ID in spec.role. Only one role can be bound, and its referenced Skills must also be selected. Execution uses native role binding, retaining platform instructions, narrowed tools, and bounded iteration; a role’s model hint cannot override the user’s model connection, key, or billing party. Excluding the role when narrowing Agent selection prevents activation. A role alone does not require model tool-calling capability; mounted Skills/Commands do.

Each Run installs the file snapshot in an isolated Cortx native temporary scope and mounts only the effective selection. Prompt resources do not grant executable trust; unselected Hooks, MCP, and code do not start. Remote MCP activates only through pinned fingerprints and the host’s bounded network policy, without granting host-process execution capability. Close the Runtime before cleaning the temporary scope. Hooks require separate exact-content deployer approval; trusted Extensions use the separate code admission boundary above.

Plugins reuse existing resource publication, rollback, grants, and revocation. Old Runs pin their original version and effective selection; new publication does not replace old work, and revoking usage cancels associated work. Original directory contents are part of the shared definition, so do not put credentials there. Model/tool credentials remain only in the user’s encrypted connections.

### Native declarative Hooks

Cortx continues to parse and execute original Hook files without another event, matching, or subprocess engine. Only command declarations marked executable by Cortx are accepted. Types without native execution semantics, including http, prompt, agent, and mcp_tool, are explicitly rejected; a parseable manifest does not imply full compatibility. Each `inspect` item’s `requiresTrust` indicates whether code approval is required, not whether the current deployment has approved it.

Ordinary users can save, validate, and publish declarations but cannot grant themselves host execution. The deployer must review all files and commands in a resource version selecting a Hook, and add the published `ResourceRevision.digest` to `GANYX_TRUSTED_PLUGIN_DIGESTS`. This is a comma-separated list of at most 128 unique lowercase SHA-256 values, empty by default and loaded on service startup; trusted fields in Agent/resource/Run are not accepted. Existing version digests are reused without another installation or trust ledger. New content digests do not inherit old approval; ordinary publication does not affect active versions. Hook approval is unnecessary when selection is narrowed to prompt resources only.

Approved Hooks execute in the current caller and Session’s native scope, authorizing only selected resources. Cortx handles stdin events, context appends, deny, timeouts, cancellation, and process-group cleanup. The environment is explicitly empty and does not inherit server `process.env`; the shell is `/bin/sh`. Hook model prompts cannot change user bindings or the billing party. Resource revocation cancels related execution; a Run must wait for executor cleanup before reaching a terminal state and releasing its session and concurrency slot.

**Approving a command Hook means trusting host code; it is not sandbox authorization.** Code can still use file, process, and network permissions the OS grants the service process; environment isolation does not prevent it from reading disk files or accessing networks. Approve reviewed code only, and do not offer automatic approval to untrusted users. Low-trust scripts require real isolation first; this implementation does not represent a temporary directory, process, or Fiber as a sandbox. Resource revocation can immediately stop related work; changing the deployment approval list requires reloading the service, and already-executed external side effects cannot be recalled.

### Multiple MCP services in a Plugin

The original manifest or `.mcp.json` retains standard `mcpServers` declarations. After selecting remote services, specify tools and transport limits in `spec.mcp` by the native IDs returned by inspect, without redefining URLs or inventing another manifest, for example:

```json
{
  "selection": ["ops:mcp:cluster", "ops:mcp:metrics"],
  "mcp": {
    "ops:mcp:cluster": { "tools": [{ "wireName": "status", "name": "cluster_status" }], "credentialRequired": true },
    "ops:mcp:metrics": { "tools": [{ "wireName": "query", "name": "metrics_query" }], "credentialRequired": true }
  }
}
```

This is a Plugin spec selection fragment; the complete object still includes kind/name/files. Every selected service must have explicit tools, and configuration for unselected services is forbidden. Tool aliases are checked for conflicts across the Agent; omitted aliases use Plugin/service/remote-tool names, and overlong names require explicit compliant aliases. Declarations support only fixed-URL HTTP/SSE, not uploaded stdio/command/env. Credential headers may retain placeholders of the form `Bearer ${TOKEN}` or `${TOKEN}`, but the host environment and literal author credentials are not used. A declared credential header requires credentialRequired.

The caller creates their own tool connections and binds each service separately in instance resourceBindings:

```json
{
  "resourceBindings": {
    "<plugin-resource-id>": {
      "ops:mcp:cluster": "<my-cluster-connection-id>",
      "ops:mcp:metrics": "<my-metrics-connection-id>"
    }
  }
}
```

Standalone HTTP/OpenAPI/MCP resources still bind a single connection ID directly, without an extra nesting layer. When a Plugin reference is narrowed, only still-selected services may be bound; unselected services are neither activated nor given credentials. Before any MCP network request, the host checks the caller connection’s exact origin and declared credential headers, failing if missing or mismatched. Run.resources.bindings records only connection ID/version, not headers; all services follow the same redaction and revocation flow. Publishing a new Plugin does not replace active versions; rotating a connection cancels only related Runs using that version. Deployer read-only review, bounded Schema, DNS pinning, and no redirects are identical to standalone MCP.

## Security and outstanding boundaries

Tool credentials are written through independent connection `headers`; only Authorization, api-key, and x-* credential headers are accepted. Database encryption binds owner, connection id, and version; responses return summaries only, and credentials cannot be read back. Connection origin must exactly match the destination. Network I/O pins DNS resolution, rejects redirects and unauthorized private networks, and redacts known credentials and sensitive fields from external responses before they enter the model.

All tools use the Cortx native approval path. Default deny rejects write/destructive tools; explicit interactive mode allows users to approve individual requests through the Run API/page without enabling full-access. Human approval grants no extra resource, code, or network permissions; see [API](api.md#human-approval-and-answers) for invalidation and audit rules. A GET or read declaration does not prove remote business semantics are safe. Uploaded files grant no shell/JS execution rights; only native command Hooks exactly approved by the deployer can run. stdio and low-trust code execution are not available. Native Web requires separate deployer asset review and has a locally verified browser usage path. Without real isolation, Worker/Fiber is not described as a sandbox. Platform work remains in progress.