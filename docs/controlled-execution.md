# Controlled CLI and optional Actions adapter

This is an optional handler for a [trusted Worker](workers.md), not another Agent runtime. Ordinary users and models can submit only JSON inputs for published tools; the deployer reviews and configures the executable, fixed argv, environment and code version. There is no user API for an arbitrary shell, uploading scripts or changing the server environment.

## Fixed CLI

After building, use it directly in a Node Worker:

```js
import { fileURLToPath } from 'node:url';
import { runWorker } from './dist/apps/server/src/worker-client.js';
import { createProcessHandler } from './dist/apps/server/src/worker-process.js';

const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());

await runWorker({
  url: 'https://agents.example.com',
  token: operatorLoadedWorkerToken,
  signal: stop.signal,
  handlers: {
    inspect_service: createProcessHandler({
      file: process.execPath,
      args: [fileURLToPath(new URL('./approved/inspect.mjs', import.meta.url))],
      timeoutMs: 30000,
    }),
  },
});
```

`operatorLoadedWorkerToken` is loaded by the deployer from a private file or secret manager, not written in resources, code examples or Agent inputs. Actions must still be declared in platform Worker configuration and pass resource selection, authorization and native tool approval; the handler table does not replace the server-side action allowlist.

The approved program reads `{input,scope:{ownerId,sessionId,runId}}` once from stdin and writes exactly one JSON result to stdout; diagnostics go to stderr. Example `approved/inspect.mjs`:

```js
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const { input } = JSON.parse(raw);
if (input.service !== 'example-api') throw new Error('unsupported service');
const response = await fetch('https://status.example.com/example-api', {
  redirect: 'error', signal: AbortSignal.timeout(5000),
});
await response.body?.cancel();
process.stdout.write(JSON.stringify({ service: input.service, endpointStatus: response.status }));
```

Replace the fixed domain in the example with a deployer-approved endpoint. It reports only the actual HTTP status, not certification of the entire business service's health. Programs that write must accurately declare `write` or `destructive`; a `read` label does not provide read-only isolation.

`file` must be an absolute path; argv is fixed, no shell is enabled and no template substitution is performed. `env` is empty by default and only variables explicitly supplied by the deployer are passed. PATH, HOME, proxies, model keys and Worker Tokens are not automatically copied. To call system programs, explicitly supply an approved PATH or use absolute paths in the program. Supplied configuration is copied when the handler is created; later changes to the original object do not change the handler.

Each call creates a separate private temporary directory as cwd. `workspaceRoot` may specify the deployer's absolute root directory; only the directory generated for this call is ultimately deleted, not the root or other task files. The default deadline is 60 seconds and can be set from 1 millisecond to 1 hour, further constrained by the parent Run and Worker signal. stdout and stderr together are capped at 128000 bytes, reducible via `maxOutputBytes`. Exceeding the limit, invalid JSON, incompletely received input or a nonzero exit fails the call; raw stderr is not returned to the user.

## Cancellation and trust boundaries

The current process adapter supports only Linux and macOS and requires `/bin/ps` for process-group inspection. Unsupported systems are explicitly rejected, without falling back to killing only the parent. Cancellation, timeout, output overflow and normal parent exit all clean up the call's separate process group: TERM first, then bounded escalation to KILL, returning only after processes and pipes are cleaned up. Background children are not left running even if the parent has exited successfully.

When cleanup cannot be confirmed, `WorkerCleanupError` is thrown with stable error code `worker_cleanup_uncertain`. `runWorker` stops the client, does not send complete and does not claim cleanup succeeded; the platform marks the outcome uncertain under lease-loss semantics and persistently quarantines the Worker. The same error code identifies the error even from a separately built handler package. Custom handlers may return normally or throw ordinary business errors only after resources they own are actually cleaned up.

The deployer can use `cleanupResources(workspace)` to await external resources owned by the program; it is not a user Hook. It is called once after processes and pipes close and before the directory is deleted. External cleanup is attempted even if process cleanup fails. If either cannot be confirmed, the private workspace is retained and uncertainty reported; a cleanup exception cannot be disguised as an ordinary failure.

A process group is not a security sandbox. Trusted programs still run as the Worker's operating-system identity and can access that identity's files and network; malicious code can escape the process group, and daemon resources such as Docker are not automatically cleaned up by killing the client. This adapter does not admit low-trust code or promise to undo side effects already issued. Deployers should use a separate low-privilege account or real container isolation, review programs and their input handling, and avoid supplying unrelated secrets to Workers.

## Reusing the legacy Actions engine

`deploy/legacy-actions-runner.mjs` is an optional trusted CLI entry point that directly calls the old `@agent-platform/actions` parse, expansion, setup and post APIs. Ganyx does not copy the expression, matrix or workflow execution engine. The old engine currently requires Bun **only in this external process**; the platform service and ordinary Node Workers do not consequently depend on Bun.

The deployer prepares a reviewed engine module and immutable workflow directory, then uses:

```js
const handler = createProcessHandler({
  file: approvedBunExecutable,
  args: [approvedLegacyRunnerFile, approvedActionsEngineModule, approvedBundleDirectory, 'workflow.yml'],
  env: { PATH: approvedToolPath },
  timeoutMs: 60000,
});
```

The first three paths and executable are deployer-specified absolute paths; the last is a fixed relative workflow path inside the directory. There are no hidden local repository paths or automatic downloads. A standalone platform installation does not require the old engine; install and review it separately only when enabling this adapter. Pin the engine module, workflow and tool versions in an immutable module or image; an action declaration digest does not prove their code identity.

Each execution copies the workflow directory into its private workspace, rejecting symlinks and special files, with a maximum of 512 directory entries and 8 MB. User input is written to the private `GANYX_INPUT_FILE` for this call, not to workflow override configuration. Trusted steps read it as JSON themselves and must not directly insert user content into a shell. `GANYX_OWNER_ID`, `GANYX_SESSION_ID` and `GANYX_RUN_ID` come from platform scope. The execution environment additionally contains only the specified PATH; it does not inject all Worker environment variables into steps.

### Optional fixed-commit source

By default, remote code is not downloaded. For remote Actions or reusable workflows, the deployer may append an **absolute path** to the static argv above, pointing to a reviewed JSON file:

```json
{
  "sourceOrigin": "https://github.com",
  "allowedActions": [
    "my-org/actions@0123456789abcdef0123456789abcdef01234567",
    "my-org/actions/.github/workflows/prepare.yml@0123456789abcdef0123456789abcdef01234567"
  ]
}
```

The example repository and commit are placeholders; replace them with actually reviewed references for deployment. `sourceOrigin` is optional and defaults to GitHub; a Git HTTP-compatible HTTPS origin such as Gitea may also be specified, without URL credentials, path, query or fragment. Local Git protocol tests may explicitly configure `http://127.0.0.1:<port>`; no other plaintext HTTP is accepted. At most 64 **exact references** are allowed, using only lowercase 40-character commit SHAs, not branches, tags or wildcards. User JSON passed to the tool cannot override these options.

Downloads use `/usr/bin/git`, do not read system/user Git configuration, follow HTTP redirects or request credentials interactively, and disallow file/ext protocols. Each call creates a separate private source cache and does not reuse a directory in the workflow bundle that claims to have been downloaded; actual HEAD is checked after fetching. Downloaded worktrees reject symlinks and special files and are limited to 8192 entries and 64 MB; internal `.git` data is excluded from this worktree limit. This is a post-download check, not a network or disk sandbox; trusted code still needs deployment-level resource limits.

The old engine continues to parse and expand the workflow. Remote repository Action metadata and the final actually expanded workflow receive the same admission checks. Unreferenced repository CI workflows are not treated as this execution plan, but Action metadata in the repository is still conservatively checked. Every actual remote reference, including transitive dependencies, must be individually approved. Docker is denied by default and can be enabled only by the dedicated handler's deployment configuration below; the old platform's nested Agent runtime is always denied. Pinning source versions is not code security certification and does not mean all third-party Actions or full GitHub Actions compatibility have been accepted. Private repositories may use the deployer authentication below; credentials are not read from workflows or models.

A successful result is `{steps:[{index,label,status,outcome,conclusion,exitCode,outputs}]}`. `outputs` contains only explicit step outputs, without internal environment, raw logs, working directory or temporary paths. Registered post hooks run after setup; failure of any step does not return success. Step logs and temporary files are cleaned with the private directory; they are not a persistent artifact repository.

| Capability | Current adapter status |
| --- | --- |
| Fixed host run, step env, conditions and step outputs | Reuses the old engine; verified in actual execution |
| jobs, needs, matrix and job outputs | Reuses the old engine; verified in actual execution |
| Local composite, JavaScript action pre/main/post and state | Reuses the old engine; verified in actual execution, without certifying every Node action runtime version |
| Local and nested reusable workflows, workflow_call inputs and outputs | Expanded by the old engine; verified specifically with local nesting in a remote repository |
| Remote action/reusable downloads | Optional deployer allowlist of exact commits; real Git HTTP/HTTPS and the actual old engine verified, without claiming compatibility with the entire public ecosystem |
| Docker actions, job containers/services | Denied by default; a dedicated handler can explicitly enable private Docker transport. The actual old engine has passed Linux Docker 29.2.0 build, mount, service network, cache/artifact reachability and normal/failure/cancellation/timeout cleanup verification; this does not imply compatibility with all images and Docker versions |
| Old review/fixbug runtime boundary action | Nested Agent startup rejected; migration examples must use the platform's unified Cortx Run |
| Platform Run private persistent artifacts | Native tools and trusted Worker uploads connected; see [Run artifacts](artifacts.md). CLI temporary directories are not automatically collected |
| Gitea REST and explicit Webhook notifications | Configurable through existing OpenAPI resources; see [business connectors](business-connectors.md). This is not an internal Actions service or complete migration of old automatic policies |
| Parallel review / fixbug migration examples | Verified with ordinary Agents, native child execution, trusted Workers, real Git and local Gitea protocol; see [code application examples](code-agents.md). This is not an Actions nested Agent or low-trust code sandbox |
| Automatic platform failure notifications | Users explicitly enable this on personal instances; it reuses existing OpenAPI resources and personal credentials and sends only fixed failure metadata. See [business connectors](business-connectors.md#automatic-platform-failure-notifications) |
| Actions cache/artifact runtime service | Optional `createActionsHandler` provides user-isolated caching and native private artifact bridging; scope and limits are below, not a complete Actions service |
| Private Git authentication | Optional HTTPS Basic/PAT matched by complete repository URL, with explicit internal CA support; real TLS fetch, new-branch push and credential isolation verified |

This is a declared controlled subset, not completion of the entire old platform migration or full GitHub Actions compatibility. Trusted `run` scripts can still invoke other programs; declaration checks cannot serve as an operating-system permission boundary.

### Optional Docker execution

This path is a trusted execution capability explicitly enabled by the deployer and is disabled by default. The deployer must separately install and review the Docker CLI and a local Unix socket daemon, and supply the following in the fixed `createActionsHandler` configuration:

```js
docker: {
  socketPath: '/var/run/docker.sock',
  executable: '/usr/bin/docker',
  runtimeServiceHost: operatorContainerReachableIPv4,
}
```

This is additional configuration for the dedicated handler, not resource JSON, a workflow or Agent input. The service and daemon must see the same local working directory; remote daemons over TCP/SSH are not supported. `runtimeServiceHost` is a specific local IPv4 address selected by the deployer. The cache/artifact HTTP service binds only to that address and a dynamic port; wildcard addresses and DNS names are not accepted. Linux usually requires the actual host address on the Docker bridge; do not assume a container can reach the host at `127.0.0.1`. Docker Desktop address translation also needs actual verification. The service still requires the random Token/signature for this call; authentication cannot be omitted. Without Docker configuration it still binds only to loopback.

Deployer-reviewed local `runs.using: docker`, Dockerfiles, and job containers/services pinned to an image digest are allowed. `docker://...@sha256:<64-character-digest>` must also be in the `allowedActions` exact allowlist; mutable tags and unapproved remote references are rejected. The Dockerfile itself, its base image, network, mounts and programs require deployment review; the platform does not parse Dockerfiles and present that as supply-chain certification.

Each call creates a private 0700 directory and 0600 Unix socket through which existing Docker CLI requests are forwarded to the fixed daemon; the socket is not mounted into containers. Containers, networks, explicit/implicit named volumes and built images are marked with a random call ID. Container names, network names, named volumes and build tags are rewritten into the call namespace to prevent users with identically named resources from sharing data, connecting to the wrong service or switching images. Subsequent inspect, deletion and private network connections using original names still resolve to the current call; custom networks and `container:<name-or-id>` mode must belong to that call. Network aliases such as service names are retained, with at most 16 network endpoints per container. Docker built-in network modes and deployer-reviewed absolute-path binds remain explicit infrastructure sharing, not tenant network or filesystem sandboxes. Ordinary anonymous volumes are removed with `DELETE container?v=1`. The fixed Docker launcher still uses this call's socket and private Docker credential directory even on build paths where the old engine reconstructs the environment; it does not read the host's default Docker login. BuildKit is disabled; buildx/session/arbitrary Docker API or custom volume driver compatibility is not implemented. Data that must persist across calls should use a deployer-reviewed host absolute-path bind, with its sharing and side-effect boundaries managed by the deployer; named volumes must not be used as implicit cross-user caches.

Shutdown first stops admission, terminates read-only/attach streams and waits for issued mutation requests such as create/start to finish. It then enumerates by this call's markers, rechecks ownership, deletes using confirmed container/network/image IDs and enumerates again; named volumes use the call's random name prefix and ownership markers. When the old engine runs `docker rm -f` early, forwarding likewise forces `v=1`, preventing a container from disappearing before its anonymous volumes can be reclaimed by ownership; `v=0` cannot retain these temporary volumes. Client disconnect does not stop observation of daemon creation results. An uncertain creation result, lost daemon, failed deletion or remaining resources on recheck reports `WorkerCleanupError` and retains the mount directory and private `scope.json` (only the call ID and daemon socket path) for deployer investigation. The workflow is not automatically replayed and Worker quarantine is not lifted. The default total shutdown wait is 30 seconds and ordinary daemon request timeout is 60 seconds; timeout does not mean resources have actually stopped. Shared pull/build layer caches are not private to the call and no global prune is performed.

After `POST /containers/{id}/wait` receives successful response headers from the daemon, waiting for exit is no longer limited by the ordinary 60-second request timeout; the call's overall deadline, cancellation and scope shutdown end it. The ordinary request timeout still applies before response headers are confirmed. HTTP-upgraded attach streams likewise follow the call lifecycle. This does not remove the Worker's overall timeout or let mutation requests wait indefinitely.

Each call permits at most 128 resource creation requests and 16 concurrent proxy requests; creation metadata and internal query responses are capped at 2 MB, upload streams at 64 MB and ordinary response streams at 16 MB. Limit or cleanup failures are not reported as success. Docker socket access is equivalent to host-level privilege; transport ownership management is not a malicious-code sandbox, and trusted scripts running as the same OS identity may bypass PATH or access the daemon directly. This capability must not be exposed for arbitrary multi-tenant code upload.

### Private HTTPS Git

The Actions source policy and [code inspector policy](code-agents.md#prepare-a-fixed-code-inspector) share an optional `git` field:

```json
{
  "git": {
    "credentialFile": "/var/lib/ganyx-worker/private/git-credentials.json",
    "caFile": "/etc/ganyx/internal-git-ca.pem"
  }
}
```

These are additional fields for each policy, not a complete policy file. Both paths are fixed by the deployer and cannot be taken from Agent input or resource JSON. `caFile` is unnecessary for a public CA; `credentialFile` is unnecessary for a public repository. The credential file has the following structure (all values are placeholders):

```json
{
  "repositories": [{
    "repository": "https://git.example.com/team/service.git",
    "username": "worker-bot",
    "token": "REPLACE_WITH_A_REPOSITORY_SCOPED_PAT"
  }]
}
```

The credential file must be a regular file at an absolute path, not a symlink. On Unix it must be owned by the current execution account and grant no group or other access (0600 recommended; read-only 0400 is also allowed). It is limited to 32 KB and 64 distinct repository entries. Usernames cannot contain colons or control characters, and tokens cannot contain control characters. The repository is a complete normalized HTTPS URL without username, password, query, fragment, trailing slash or encoded path; path segments support letters, digits and `_~.-`, and must exactly match the actual Git target. Actions use `<sourceOrigin>/<owner>/<repo>.git`; each private transitive dependency needs its own entry. An unmatched target does not borrow another repository's entry and may reject an unauthenticated request. Incorrect or malformed credentials do not trigger interactive login or an automatic switch to another identity.

The Basic username/PAT is sent only through URL-scoped environment configuration for a single Git subprocess. It does not appear in argv, URLs, `.git/config`, workflow or check-program environments, or ordinary tool results; system/user credential helpers are not enabled. All Git requests still prohibit redirects and verify TLS; this option cannot disable verification. An explicit internal CA file must be a regular file at an absolute path, not a symlink, and at most 256 KB. Only the HTTPS method above is supported; SSH, interactive OAuth and automatic Git credentials for workflows are not supported. A personal Gitea REST tool connection remains a separate authorization.

Cancellation and timeout still use the existing process-group adapter to clean up Git, network connections and temporary checkouts; a completed remote push cannot be undone. The credential file belongs to the trusted Worker's deployment identity and is not automatically generated per platform user; authorize only callers entitled to use that deployment identity. **This is not a secrets sandbox**: trusted code under the same OS identity can still read deployment files or process environments. Low-trust code requires separate isolation; environment non-inheritance alone cannot establish safety.

## Optional cache and artifact service

When runtime services used by `actions/cache` / `actions/upload-artifact` are needed, pass the fixed workflow above to the built dedicated handler:

```js
import { createActionsHandler } from './dist/apps/server/src/worker-actions.js';

const handler = createActionsHandler({
  runtimeFile: approvedBunExecutable,
  engineFile: approvedActionsEngineModule,
  bundleRoot: approvedBundleDirectory,
  workflowFile: 'workflow.yml',
  cacheDirectory: '/var/lib/ganyx-worker/actions-cache',
  namespace: 'review-workflow-v1',
  env: { PATH: approvedToolPath },
  timeoutMs: 60000,
});
```

Use it as the handler in `runWorker({ handlers: { approved_workflow: handler }, ... })`; platform action declarations, resource selection, personal permissions and approval still apply. All paths, namespaces, workflows and optional `sourcePolicyFile` are fixed by the deployer, not generated from model input. The example absolute path is a deployment placeholder; create the private cache directory in advance (Unix 0700). Use an explicit namespace for each application/workflow version; a namespace is reused only for the same platform user, never across users. This is not a Project/Task layer and does not grant script sandbox permissions.

For each call the handler starts a temporary loopback HTTP service, injects five `ACTIONS_*` environment variables and continues to use the original CLI process-group cleanup. The service uses a random Bearer credential for the call and HMAC URLs bound to objects/operations. Signed URLs are short-lived read/upload capabilities and are not written into business definitions or retained long term. Completion or cancellation closes listeners and connections, waits for already-started native artifact uploads to finish, then releases the cache database; old Tokens and URLs cannot be used for later calls. No public service, second Agent Loop or workflow scheduling queue is opened.

The cache implements legacy cache v1 reserve, chunked upload, commit, exact restore and prefix restore. Entries cannot be read before commit; the same namespace/owner/key/version cannot be overwritten, and only one concurrent commit across calls succeeds. Entries are retained for seven days; expired entries are reclaimed in new commit transactions. Each entry is at most 2 MiB; each user across namespaces is limited to 128 entries/32 MiB, and the entire cache database to 4096 entries/256 MiB. Limits cause explicit rejection, not silent deletion of unexpired user caches. Cache service v2, remote shared cache clusters and arbitrary client versions are outside the certified scope.

Artifacts implement the Twirp Create/Finalize/List/GetSignedArtifactURL and Azure block/blob upload subset. After Finalize validates size and any supplied SHA-256, the artifact enters the platform's private Run artifact service via the existing `context.saveArtifact`. Repeated Finalize reuses the same upload without creating a separate artifact ledger. Uploaded content is preserved as `<name>.zip`; the platform does not automatically extract or execute it. The auxiliary service lists only artifacts from this call, does not support cross-Run discovery/download and does not accept DeleteArtifact to bypass platform management authorization. Saved files remain available after the call via the native Run API/UI, subject to existing ownership and deletion rules.

Each service permits at most 16 uncommitted caches and 16 artifacts, at most 128 chunks per cache or artifact, and at most 8 MiB of retained upload content in total. It also permits at most eight concurrent request handlers, request bodies of at most 2 MiB (16 KiB for JSON metadata), and 16 network connections. Chunks with overlaps, gaps, unknown block IDs or duplicate block IDs are rejected. Each artifact is at most 2 MiB and remains subject to native Run/personal total quotas. The service rejects this Run's Tokens when present directly or assembled across chunks; it does not scan inside archives or provide DLP for arbitrary secrets. Deployers must review workflows, must not put secrets in caches or artifacts, and must not treat a trusted Worker as OS isolation between malicious users.

### Database targets and recovery

`cacheDirectory/actions.sqlite` is the optional Worker's separate cache database, mode 0600, using `migration/platform/before/002_worker_cache_schema.sql`. The platform users, Runs and artifacts database still uses only `001_platform_schema.sql`. **The two files target different databases and must not be applied in bulk from the directory to the same database.** New empty databases are initialized transactionally by the platform or handler respectively. Existing mismatched schemas are explicitly rejected, without resetting data or converting the platform database into a cache database. This is not a second development patch to append to the platform database.

The cache is not authoritative task data. For backup, stop the Worker, wait for calls and connections to drain, then use a consistent SQLite backup (or copy the database after shutdown); restore to a private directory and preserve namespace/user ownership. Do not copy only the main file while WAL is active. To discard a cache, the deployer may stop the Worker, move the exact cache file while keeping a backup, then use a new empty directory; do not also delete the platform database or Run artifacts.

## Verification

Ordinary `npm test` verifies fixed CLI, real TERM-resistant descendant processes, cleanup after normal parent exit, survival of unrelated processes, no confirmation of uncertain cleanup, and Actions admission test fixtures. Real Cortx/Synax → Worker HTTP → Node CLI is included in native integration and build artifact tests.

Optional old-engine tests do not download external dependencies or call external models. Set `GANYX_LEGACY_ACTIONS_MODULE` to the absolute path of an approved old module and `GANYX_ACTIONS_RUNTIME` to the absolute Bun path, then run `node --import tsx --test apps/server/src/worker-actions.test.ts apps/server/src/worker-actions-sources.test.ts`. The latter temporarily creates real Git repositories and a local Git HTTP service to verify fixed-commit downloads, nested reuse, transitive outputs, prepopulated cache bypass and invalid-code admission. When the module is not supplied, real old-engine cases explicitly skip; admission fixtures cannot be treated as evidence of old-engine execution.

`action-runtime-services.test.ts` covers real HTTP protocol, chunks and digests, two-user/namespace/token isolation, immutable concurrent commits, expiry and quotas, refusal to overwrite another database, cancellation waiting and temporary credential blocking. `worker-action-services.test.ts` runs the real engine when an old module is explicitly supplied and verifies the two-user Cortx → Worker HTTP → old workflow → native platform artifact path and rejection of cross-user downloads. `test:build` also verifies that the built Node handler can find the runner and separate SQL.

`private-git.test.ts` creates a synthetic CA and local HTTPS `git-http-backend` to verify real private fetch, new-branch push after checks, unchanged base ref, complete URL matching, rejection of invalid files/permissions, wrong tokens, unknown CAs and redirects, and cleanup of TLS connections and directories after cancellation. When the old engine is explicitly supplied it also verifies that a real remote JavaScript Action does not inherit the Git authentication environment. It does not read real Git keys or use local fixtures to claim all Git providers are certified.

Standard client compatibility tests use an optional fixture outside the platform dependency graph. Install pinned versions into a separate temporary directory with `npm install --ignore-scripts --no-audit --no-fund --prefix <fixture> @actions/cache@4.1.0 @actions/artifact@2.3.2`, set `GANYX_ACTIONS_CLIENT_FIXTURE=<fixture>`, then run `node --import tsx --test apps/server/src/action-runtime-clients.test.ts`. The test actually creates/restores tar caches and uploads/lists/downloads ZIPs; without the fixture it explicitly skips and does not automatically download. Node 24 client paths on macOS and Linux x86_64 have been verified (Linux includes zstd cache); this does not certify all Actions distributions or the complete GitHub service.

Run the real Docker-specific suite separately with `npm run test:docker`; it is not mixed into ordinary unit tests, does not automatically download images or connect to a developer server. Set the following only in an authorized isolated Linux test environment:

```sh
export GANYX_DOCKER_TEST_AUTHORIZED=1
export GANYX_DOCKER_TEST_SOCKET=/var/run/docker.sock
export GANYX_DOCKER_TEST_CLI=/usr/bin/docker
export GANYX_DOCKER_TEST_IMAGE='<reviewed-image-containing-Node-sh-sleep>@sha256:<actual-digest>'
export GANYX_DOCKER_SERVICE_IMAGE='<reviewed-nginx-image-listening-on-port-80>@sha256:<actual-digest>'
export GANYX_DOCKER_SERVICE_HOST='<specific-local-IPv4-reachable-from-containers>'
export GANYX_LEGACY_ACTIONS_MODULE='<absolute-path-to-reviewed-legacy-Actions-module>'
export GANYX_ACTIONS_RUNTIME='<absolute-path-to-reviewed-Bun>'
npm run test:docker
```

Replace the angle-bracket placeholders in the example; images must already exist. The Worker, daemon and test images must see the same working-directory path. If the test process is in a temporary container, bind the directory at the same path, and the service address must be bindable in that process's network namespace and reachable from task containers. The test creates resources with random per-call ownership and performs no global prune; it does not certify a sandbox for low-trust code. The inventory of existing fixed-tag resources must remain unchanged before and after the test. On failure, first retain the diagnostics directory, then verify cleanup only using this call's ID from `scope.json`, resource labels and immutable resource IDs.

The dedicated suite covers isolation of same-named containers/networks/named volumes across two calls, host binds and anonymous volume reclamation; the real old engine running a Dockerfile Action, job container and nginx service; two-user cache isolation and restoration and native artifact callbacks; and cleanup after failure, cancellation and timeout. Docker `/wait` must forward response headers before the container exits so the CLI can continue sending the start request; ordinary regression tests retain this protocol timing check too. The current certification baseline is Linux x86_64, Node 24.19.0, Bun 1.3.14 and Docker 29.2.0; other platforms/versions still require deployer verification.
