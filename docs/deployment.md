# Installation, upgrade, and recovery

Node.js 24 LTS, npm, and single-process SQLite are supported; multiple replicas writing the same database are not. Hono's multi-runtime capability does not mean other runtimes are certified for this project. The paths below are deployment examples: replace them with your own new directories and do not overwrite existing services.

## Installation and configuration

Run `npm ci` and `npm run build` on the complete repository on the target OS/CPU. Internal framework archives are supplied with the repository and require no developer-local paths or private Git login; see [licensing](distribution.md) for distribution rights. Do not copy `node_modules` across systems. If SQLite/Argon2 prebuilds are unavailable, Python, make, C/C++ build tools, and Node headers are required. Offline installation requires the complete dependencies separately; copying the npm cache alone is not guaranteed to work.

Run as a dedicated low-privilege OS user, create a 0700 data directory and a 0600 configuration file outside the repository. The master key is a separate **32-byte binary file**, created only once. Its parent directory must already exist; `wx` refuses to overwrite an existing key:

```sh
node -e 'require("node:fs").writeFileSync("/etc/ganyx/master.key",require("node:crypto").randomBytes(32),{mode:0o600,flag:"wx"})'
```

Do not put the master key in the data directory, Git, images, logs, or model context, and do not substitute hexadecimal text for the 32-byte file. Back it up separately with encryption; if lost, connection and channel credentials cannot be decrypted. There is currently no master-key rotation tool; replacing the file is not a migration.

Create `/etc/ganyx/server.env` (0600) using `apps/server/.env.example` as a reference:

```dotenv
GANYX_HOST=127.0.0.1
GANYX_PORT=3090
GANYX_PUBLIC_ORIGIN=https://agents.example.com
GANYX_DATA_DIR=/srv/ganyx-state
GANYX_MASTER_KEY_FILE=/etc/ganyx/master.key
GANYX_REGISTRATION_ENABLED=false
GANYX_DECISION_ENABLED=false
```

There is no default user, administrator password, or shared model key. See [platform management and shared models](platform-management.md) for administrator bootstrap and both Synax deployment modes. For the first account, registration may be temporarily enabled during a network-restricted bootstrap window; disable it and restart afterward. Anyone with access can register while it is enabled; it is not an invitation system. Users manage their own resources; company systems use personally created, revocable application tokens limited to Agents. There is no OIDC/team directory yet; multi-user support is not a complete enterprise identity platform.

```sh
node --env-file=/etc/ganyx/server.env dist/apps/server/src/server.js
```

Configuration is not automatically read from the repository's `.env`. Production requires the matching workspace, `dist`, lockfile, archives, and production dependencies from `npm ci --omit=dev`; copying only server.js is insufficient. Use a separate release directory and switch the process manager's working directory only after verification; do not deploy in source watch mode.

`GET /health` returns `stage: platform`; HTTP health does not prove model/Slack or task availability. Each user creates a model connection, publishes an Agent, binds an instance, and then makes an authorized minimal call. Invalid keys or incompatible capabilities fail explicitly; the billed party is not changed automatically.

## Same-origin web and networking

Static pages are in `dist/web` and are not automatically hosted by the backend. Configure a reverse proxy to serve the same HTTPS origin: forward `/v1/`, `/health`, `/openapi.json`, and `/webhooks/` to the backend and serve static files for other paths. Preserve the original Host/Origin; `GANYX_PUBLIC_ORIGIN` must exactly match the browser origin. Do not rewrite external requests as trusted origins. Cookie writes still require CSRF protection; do not bypass failures with permissive cross-origin settings.

Disable buffering and caching on SSE paths, set sufficient read timeouts, and pass through events and `Last-Event-ID`. Set proxy rate and request-body limits. Expose `/internal/workers/` only to trusted Worker networks with TLS, not to the general public internet. Authorize private models and tools with exact `GANYX_ALLOWED_PRIVATE_ORIGINS`; do not allow arbitrary origins.

Workers, host commands, Docker, native modules, and decision accounts are disabled by default. Before enabling them, review [security](security.md), [Workers](workers.md), [controlled execution](controlled-execution.md), [resources](resources.md), and [decision](decision-benchmark.md), respectively. Trusted configuration/code, pinned Git/Action versions, external keys, and Worker credentials are deployment assets and cannot be overridden by Agent parameters.

## Consistent backup

Use an explicit **whole-directory backup with the service stopped**; no separate archive protocol or online snapshot service is introduced. Run artifacts and metadata are in the same SQLite database, and workspaces must also be saved. Copying only `ganyx.sqlite` while running omits WAL and associated files and is unsupported.

1. Stop new admissions at the proxy, send SIGTERM to the platform, and wait for a clean exit. The platform closes admission first, then waits for Run/Worker cleanup; sending the signal does not mean it has exited. If cleanup fails or the Worker outcome is uncertain, isolate and confirm the remote has stopped first; do not automatically retry side effects.
2. Stop associated Workers and separate cache writers, and verify that no other process writes to the directory.
3. Copy the entire `GANYX_DATA_DIR` to a **new** private directory. The example requires `/srv/ganyx-backups` to exist with mode 0700; verify each command succeeds and stop immediately if the destination exists:

   ```sh
   test ! -e /srv/ganyx-backups/2026-10-20 && cp -a /srv/ganyx-state /srv/ganyx-backups/2026-10-20
   ```

   Include the database, any WAL/SHM files, and the entire workspaces directory. Do not combine files from different points in time. Backups contain private inputs, history, artifacts, and login digests; encrypt and protect them under a retention policy, and do not upload them publicly.
4. Back up the master key, protected configuration, immutable trusted module files, and actual code/dependency versions **separately**. The optional Actions cache is in the Worker-specified directory and is not automatically part of the platform data directory. Stop writers and back it up separately, or explicitly discard the rebuildable cache. It is not the sole copy of Run artifacts.
5. Rehearse recovery in an isolated new path and restore admission to the original service only after checks pass. A successful copy does not prove recoverability.

## Recovery and upgrade

Restore to a new path, retaining the old directory and backup. Do not overwrite a running database. Copy the complete backup, verify 0700/0600 permissions, the service user, and the matching external master key, and point the new process at the restored directory.

Initially leave production channels and Workers disconnected, registration and decision disabled, and networking restricted. Check health, accounts, Agent/resource versions, instance/connection summaries, personal history, and artifacts; verify other users still cannot read them. Use an authorized test account for real model verification without reading another service's environment. Recovery retains old sessions, tokens, and Inbox; revoke authorization if compromise is suspected. Recovery does not transparently resume interrupted Runs or replay external writes.

Upgrade using a new release directory, a stopped-service snapshot, and validation on a fresh data copy:

1. Pin old and new code, lockfiles, and native dependencies; retain the old release directory.
2. After a complete backup, start the candidate on a fresh copy of the data and verify login, authorization, history/artifacts, and authorized examples.
3. Switch the entry point after validation. On failure, stop the candidate, preserve the failure state, and recover using the old code and a fresh copy of the complete pre-upgrade snapshot. Do not give a database written by new code directly to old code.

The platform database currently has `user_version=5`. Stop and save a complete snapshot before upgrading; verify the target is the platform database, not the Worker cache. Startup first verifies the existing database's master-key binding, then performs missing migration steps in one transaction; do not manually repeat them. A key mismatch does not update the schema or database version:

1. Empty database: `migration/platform/before/001_platform_schema.sql` creates v1. For existing v1, check the complete supported structure, then apply `003_environment_schema.sql` in the same directory to reach v2. Early development databases missing tables/columns and unknown versions are explicitly rejected.
2. v2: run `migration/accounting/before/001_run_accounting.sql` and `002_backfill_run_totals.sql` in order in the same immediate write transaction. The first adds deletion deduplication digests, event counts, and triggers; the second aggregates sequence numbers and UTF-8 byte counts once per Run and marks v3 only after success. Long histories require corresponding downtime on the first upgrade. v3 startup does not repeat the backfill. There is no after step.
3. v3: run `migration/applications/before/001_applications.sql` to add applications, credentials, session ownership tables and indexes, and mark v4. Application ownership is not guessed for original tokens or historical sessions. There is no after step.
4. v4: run `migration/administration/before/001_platform_management.sql`. Existing accounts remain ordinary users and old applications stay enabled; the first administrator must be explicitly designated. See [platform management and shared models](platform-management.md) for model groups, authorization, separate services, and offline recovery.
5. Check `PRAGMA user_version` and `PRAGMA foreign_key_check`; sample-compare `run_event_totals` against the maximum sequence and `sum(length(cast(data AS BLOB)))` per Run in `run_events`. Events are only appended or deleted, never directly UPDATEd. Preserve the failure state if migration fails. When rolling back the application, restore the corresponding stopped-service backup rather than giving the new database directly to the old program.

`migration/platform/before/002_worker_cache_schema.sql` is only for the separate Worker cache database and must not run on the platform database. See [environments and tool connections](environments.md) for personal environments and optional K8s deployment.

## Validation scope

Validate the candidate package in a temporary Node.js 24/Linux environment without services or production mounts:

```sh
npm ci
npm run build
npm run typecheck
node --import tsx --test apps/server/src/deployment.test.ts
npm run test:build
```

Deployment tests use real SQLite, Cortx/Synax, a local model protocol, and synthetic accounts. They restore a v2 layout with an additional 100,000 UTF-8 events to a separate directory and verify event sequences and bytes, user permissions, original ciphertext, artifacts, and workspaces. They also inject migration failures and check that the database version, events, and pre-upgrade backup remain unchanged. Reported copy and migration times reflect only test data and are not production recovery time limits. Build tests separately start the candidate service and verify existing APIs.

v2 was reconstructed from real application data and historical structure; this does not establish compatibility between arbitrary official releases. Production upgrades must still be rehearsed on an isolated copy with **the actual old and target versions**, recording actual data volume, downtime, recovery duration, and the permitted rollback data window.

Authorized isolated Linux standalone installation and Docker cleanup have been verified; that does not constitute production deployment. Future public distribution still requires license confirmation and external certification. Current work is limited to local development and test commits; it does not automatically push, publish, or modify existing services.
