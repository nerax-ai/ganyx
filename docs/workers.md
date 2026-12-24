# Trusted Workers

Workers are optional external tool execution adapters, not a second Agent loop, a user task queue or a sandbox. Cortx still runs the Agent; Ganyx RunService remains the sole manager of callers, permissions, budgets, history and final states. Workers are intended for business programs reviewed by the deployer; ordinary users cannot upload commands or register Workers.

## Enable and select tools

Disabled by default. Set `GANYX_WORKER_CONFIG_FILE` on the server to a private JSON file with Unix permissions 0600 and a maximum size of 1 MB. For example:

```json
{
  "leaseTtlMs": 30000,
  "actions": [{
    "id": "inspect_service",
    "description": "Read the operator-approved service health endpoint",
    "sideEffects": "read",
    "inputSchema": {"type":"object","properties":{},"additionalProperties":false},
    "outputSchema": {"type":"object","properties":{"healthy":{"type":"boolean"}},"required":["healthy"],"additionalProperties":false}
  }],
  "workers": [{
    "id": "service-reader-1",
    "token": "REPLACE_WITH_A_RANDOM_BASE64URL_TOKEN_AT_LEAST_32_CHARACTERS",
    "actions": ["inspect_service"],
    "capacity": 2
  }]
}
```

Tokens use only letters, digits, `_` and `-`. Generate a separate token for each Worker; do not reuse user Tokens, model keys or other Workers' tokens. Configuration changes require a restart; resource JSON cannot grant itself deployment privileges. Leases default to 30 seconds and allow 100 ms to 60 seconds. Production settings should account for actual network latency and cleanup time; 100 ms is only suitable for deterministic local tests. Capacity is the total lease capacity for one Worker identity, not a separate allowance for each client process.

Once enabled, “Resources → Extension” can select the exact version and action contributions of `@ganyx-worker/actions`. The version is derived from a digest of the complete action declarations, so changed declarations cannot continue to claim the old version. Create, validate and publish a resource as with other Extensions, then reference it from an Agent; selecting one action does not expose the others. Ordinary users still use existing flows for publishing, sharing, revocation and instance model bindings.

This digest pins the action contract; it does not prove the byte identity of the remote program. Deployers must deploy approved handlers as immutable modules or images and review `sideEffects`. A remote program does not become an operating system read-only sandbox by declaring `read`. `write` and `destructive` tools still use native approval and default to deny; only an interactive Run with a personal login can approve each request.

## Node Worker author entry point

After building, import `runWorker` directly from `dist/apps/server/src/worker-client.js`; no server database, Cortx or TypeScript loader is required. Place the following file in the project root and run it only in a deployer-trusted process:

```js
import { readFile } from 'node:fs/promises';
import { runWorker } from './dist/apps/server/src/worker-client.js';

const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => stop.abort());
}
await runWorker({
  url: 'https://agents.example.com',
  token: (await readFile(process.env.WORKER_TOKEN_FILE, 'utf8')).trim(),
  concurrency: 2,
  signal: stop.signal,
  handlers: {
    async inspect_service(_input, context) {
      const response = await fetch('https://status.internal.example/health', {
        signal: context.signal,
        redirect: 'error',
      });
      try { return { healthy: response.ok }; }
      finally { await response.body?.cancel(); }
    },
  },
});
```

A handler receives JSON input and `{scope:{ownerId,sessionId,runId},signal,saveArtifact}`, and returns JSON conforming to outputSchema. Scope is platform-provided ownership information, not a user authorization credential, and must not be overridden by tool input. Model keys, history and other resource credentials are not sent with the job; the platform still redacts known credentials. The deployer separately supplies the Worker's own infrastructure secrets; do not copy the entire server environment to it.

Handlers must respond to signal and return normally or throw an ordinary business error only after their I/O, processes and other resources have been cleaned up. If cleanup cannot be confirmed, throw `WorkerCleanupError`; the client stops without acknowledging cleanup and the platform treats it as disconnected. The client automatically maintains the lease and signals cancellation, disconnection or local shutdown. It cannot forcibly terminate an arbitrary JavaScript Promise or prove that an external program ignoring the signal has stopped. For fixed argv, JSON stdin and real process-group cleanup, use the [controlled CLI/Actions adapter](controlled-execution.md); arbitrary user shell strings are not accepted.

Client concurrency defaults to 1 and is capped at 32, but server capacity and the action allowlist are always the final limits. Only HTTPS and local HTTP origins are accepted; redirects are not followed. Authentication failure or protocol errors stop the client; do not blindly retry an execution that may already have started. A process manager should report exit status; correct the configuration before restarting.

The handler context also provides `saveArtifact({ name, mediaType, contentBase64 })` to save a private file for the active job and return native artifact metadata. There is no need to pass owner, Run or lease: the client adds them and waits for upload. A failed upload does not report job success. Explicitly await it; see [Run artifacts](artifacts.md) for file limits, the internal protocol and read permissions.

## Leases, cancellation and failures

- Each external call is bound to a real active Run, session and native tool call ID. The same call cannot be dispatched twice. A Run allows at most 32 external calls, and the service at most 256 active external jobs. Input and result are each limited to 128 KB and validated against schemas.
- `claim` only reserves a job; a Worker must receive a successful `start` acknowledgment before executing. An expired lease that has not started can safely be reclaimed with an incremented fence; the old Worker's start, heartbeat and results are all rejected.
- An execution that disconnects after starting is marked `uncertain`. The parent Run fails with `worker_execution_uncertain`; later model text cannot conceal it as success, and it is not automatically rerun. Lease isolation can reject stale results but cannot undo external side effects already incurred.
- Cancellation, timeout and revocation propagate to the Worker. A started job first enters `cancelling`; the platform retains Run, Session and concurrency capacity until the Worker completes after cleanup. Heartbeats during cancellation cannot extend the acknowledgment deadline indefinitely. Missing acknowledgment at expiry is treated as uncertain, without claiming that the remote process stopped.
- An uncertain Worker is persistently quarantined and receives no new jobs. The quarantine record is independent of user Run history and is not cleared by deleting the session. The deployer must stop and verify all old processes first, then configure and start a new Worker identity and token. There is currently no automatic quarantine release or late-result override.
- After a server process crash, old Runs remain interrupted; started external jobs become uncertain and unstarted jobs are cancelled, without restoring original input or transparently replaying. Normal shutdown rejects new user calls but retains internal cleanup endpoints, waiting for acknowledgment or a disconnection determination before closing SQLite and HTTP.

SQLite stores only ownership references, action, state, fence, lease digest and deadline, not raw input, results or plaintext lease tokens. Input lives only in active memory; results enter existing Cortx tool events and Run history. The minimal lease ledger is not an independent Invocation scheduler. Only one server process may manage a given SQLite database; distributed exactly-once is not claimed.

## Internal HTTP contract

Dedicated endpoints are entirely separate from the user API:

| Endpoint | Request | Successful result |
| --- | --- | --- |
| `POST /internal/workers/claim` | `{}` | `{job:null}` or a job containing action, input, scope and lease |
| `POST /internal/workers/{id}/start` | `{fence,leaseToken}` | `{expiresAt}` |
| `POST /internal/workers/{id}/heartbeat` | `{fence,leaseToken}` | `{cancelled,expiresAt}` |
| `POST /internal/workers/{id}/artifacts` | `{fence,leaseToken,artifact:{name,mediaType,contentBase64}}` | 201 and native artifact metadata |
| `POST /internal/workers/{id}/complete` | `{fence,leaseToken,outcome,output?}` | 204, no response body |

`outcome` is succeeded, failed or cancelled; regardless of outcome, complete means the handler has cleaned up. Invalid success output returns 422 and terminates the tool call; it cannot remain running awaiting repair. Overall Run success is still determined by the native execution result, while uncertain external execution forces failure.

Every endpoint requires a separate Worker Bearer Token, rejects browser Origin, user Cookie and user/App Token, and accepts no owner, time or permission overrides. A running service can expose `/internal/workers/openapi.json` to the same credentials; it is generated from actual Hono routes and is not mixed into the user contract at `/openapi.json`. Reverse proxies should restrict this entry point to the Worker network, enable TLS and rate-limit requests. The word internal in a URL is not network isolation.

## Verified and remaining boundaries

Tests cover real Cortx/Synax tool calls, model and event isolation between two users, HTTP Worker round trips, capacity, expired lease reclamation and fencing, revocation, cancellation cleanup, uncertain results, real process crashes and SIGTERM cleanup of the Node build. The model remains a local protocol service, not acceptance of real model task performance.

Currently integrated are trusted Node handlers, fixed CLI, private artifact upload and an optional Actions host subset reusing the old engine. Remote Action/reusable support uses a deployer-approved exact commit allowlist and [private HTTPS Git](controlled-execution.md) authentication. [Controlled execution](controlled-execution.md) provides user-isolated cache and a native artifact bridge. [Docker transport](controlled-execution.md) is disabled by default; approved Linux real Dockerfile Action, job/service, mount, concurrency isolation and cleanup have been verified. This is not a malicious-code sandbox or certification of all Actions. [Business connectors](business-connectors.md) and [code Agent examples](code-agents.md) provide notification, Gitea PR and review/fixbug combinations; see [channels](channels.md#gitea-raw-repository-events) for raw repository events. The controlled execution matrix defines actual supported and rejected cases; compatibility with all old workflows is not promised.
