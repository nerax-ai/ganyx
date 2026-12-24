# Platform management and model groups

## Administrators and authorization

Use the same Ganyx Web and same-origin login. The personal menu at the lower left of the sidebar opens profile, personal settings, tokens and access, or sign-out. Only administrators see Platform Management; they can return to the workspace after switching. The server checks administrator identity on every request; application tokens cannot administer the platform. Browser writes still require the existing same-origin and CSRF protections.

1. On a new installation, follow the [deployment instructions](deployment.md) to register the deployer's own account on a restricted network, then stop the service and disable public registration. On upgrade, existing users remain ordinary users by default. Verify that the account belongs to the designated deployer; do not grant administration based on registration order or a guessed username.
2. After stopping and backing up, run `node --env-file=/etc/ganyx/server.env dist/apps/server/src/admin-bootstrap.js <verified-username>` in the built directory with **the same environment configuration**. If the environment is already injected, use `npm run admin:bootstrap -- <username>`. Only an existing enabled account may be designated initially; plaintext passwords are not accepted. The account's existing login sessions are invalidated.
3. Start normally and sign in again, then open the personal menu → Platform Management. Create users, grant or revoke administrator status, and enable or disable accounts. Keep at least one enabled administrator. A role change signs out that user's sessions; disabling also revokes the user's tokens and cancels active tasks. Old tokens are not restored automatically.
4. System Settings changes the platform name, public registration switch, and default group. Once saved, the registration switch overrides the initial `GANYX_REGISTRATION_ENABLED` and persists across restarts; the backend is the final admission authority. Administrators can still create users. The platform name appears in the browser tab after login.
5. Resources and Applications displays public Agents, Skill plugins, and tool resources by published version. Unpublishing disables the resource and makes it private; the owner retains the data and can republish after review. Disabling an application stops active calls and permanently revokes old tokens; its owner must issue new tokens after re-enabling it. The overview reports status and success proportion for runs created in the last 24 hours; a dash appears when there are no runs. Select the enabled application count to open the application catalog. Recent administrative actions show only audit summaries; administrative audit records contain actor, action, object ID, and time, not passwords, keys, or request bodies. Administrators have no access to other users' private sessions, personal connections, or approval permissions.

## Default: deploy Ganyx only

Do not set `GANYX_SYNAX_*`. The process calls the managed gateway in `@synax-ai/server` directly, without another listening port. Synax configuration and upstream credentials are stored in `GANYX_DATA_DIR/synax-models.bin`, protected with a separate purpose key derived from the external Ganyx master key. Ganyx no longer stores another copy of shared-model upstream credentials. Approve private upstreams precisely through `GANYX_ALLOWED_PRIVATE_ORIGINS`.

## Separate deployment: Ganyx + Synax

Use the separate host `dist/apps/server/src/synax-managed.js` from the same release. It starts only the managed Synax service, not Ganyx, Web, or a model process, and does not read the user database; the original `synax start` is not this contract. A service exposing the same version of the managed contract may also be used. Do not reverse-proxy the management API to browsers. Use trusted TLS between services, restrict access to the Ganyx backend, and disable stream buffering. The example below uses loopback on one machine.

In a separate private configuration directory, create a random 32-byte binary root key and two different random service tokens (32 random bytes encoded as hexadecimal text, with file permissions 0600). Do not reuse the Ganyx master key, user tokens, or upstream keys. Synax environment:

```dotenv
SYNAX_MANAGED_HOST=127.0.0.1
SYNAX_MANAGED_PORT=3091
SYNAX_MANAGED_DATA_DIR=/srv/synax-managed
SYNAX_MANAGED_KEY_FILE=/etc/synax/models.key
SYNAX_MANAGED_ADMIN_TOKEN_FILE=/etc/synax/admin.token
SYNAX_MANAGED_INFERENCE_TOKEN_FILE=/etc/synax/inference.token
SYNAX_MANAGED_ALLOWED_PRIVATE_ORIGINS=
```

Run `node --env-file=/etc/synax/server.env dist/apps/server/src/synax-managed.js`, or use `npm run start:synax` when the environment is already injected. Configure exact private upstream origins as needed. Add the following to the existing Ganyx configuration; use read-only copies of the two token files with the same values, without sharing the root key or data directory:

```dotenv
GANYX_SYNAX_URL=http://127.0.0.1:3091
GANYX_SYNAX_ADMIN_TOKEN_FILE=/etc/ganyx/synax-admin.token
GANYX_SYNAX_INFERENCE_TOKEN_FILE=/etc/ganyx/synax-inference.token
GANYX_ALLOWED_PRIVATE_ORIGINS=http://127.0.0.1:3091
```

Preserve existing private addresses and append using commas. HTTP is allowed only on trusted loopback or isolated networks. Between containers, use the service's actual address. Gateway failures and permission or token errors do not fall back to a personal connection or the embedded gateway. Rotate service tokens on both sides of a separate deployment together and restart.

## Shared models

- Under Platform Management → Platform Models → Add Provider, choose OpenAI Chat, OpenAI Responses, or Anthropic and enter the protocol's base URL and API key. Keys are write-only; changing the address or protocol requires a new key. Replacing or revoking a key interrupts affected active calls; revoke the old key upstream as well to invalidate it there.
- Add a model group with a lowercase ID and upstream model identifiers, declaring the tools, structured output, attachments, and capacity actually supported. Add and reorder multiple members. Synax filters each member by capability and capacity, fails over in order, and applies passive cooldown. Ganyx does not duplicate the routing policy. The page displays credential readiness, attempts/calls, failures, and known tokens; these are neither a connectivity guarantee nor a bill and reset on process restart.
- Search by provider, protocol, group name, or upstream model ID. Use Model Group → Configuration and Authorization → Usage Authorization → Select User → Grant Access. Member drafts are retained when switching between member configuration and authorization in the same sidebar; save before closing. Revocation requires confirmation. Administrators also need authorization. The default group applies only to new instances, grants no access, and does not change existing instances. Under Personal Workspace → My Agents → My Instances, select a platform group or personal model connection. Users without authorization retain the personal connection experience. Applications use the owner's bound instance and do not pass models, upstream credentials, or administrator tokens directly. Authorization is rechecked on execution; revocation aborts active calls.
- API: GET `/v1/platform/models` lists only groups authorized for the caller. POST `/v1/instances` accepts `platformGroupRef` instead of `connectionId`; when both are omitted it uses an authorized default group. PATCH accepts at most one of the two fields. The database retains the instance connection foreign key and creates a user-owned reference record for a platform group, with external protocol synax and no base URL or personal credentials. A group ID is bound to a unique ref; recreating a group with the same name does not inherit authorization.
- Existing personal connections are not automatically imported into shared models. For migration, an administrator configures Synax with a new key, grants access, and verifies a new instance before the owner switches. A new session is recommended after switching; old history is not replayed. Do not copy files encrypted with different root keys directly between deployment modes. When switching to a new gateway, reconfigure, reauthorize, and explicitly rebind.

## Upgrade, backup, and recovery

Stop the service first and retain the complete old data directory, matching external keys, and previous release. The v4-to-v5 migration adds accounts, application status, authorization, group references, and audit in one SQLite transaction; it does not backfill an administrator. Back up the entire Ganyx data directory for embedded deployments. For separate deployments, also stop and back up the entire Synax data directory. Seal the corresponding root keys and service tokens separately from the data. Restore to a new directory and verify database integrity, roles, group refs, permissions, old connections, and sessions. Make a minimal call with a test account; never automatically replay historical requests. Run only one writer at a time and do not give v5 data directly to an older binary. After recovery, review permissions and tokens revoked since the backup before reopening access.

`npm run build && npm run test:build` covers a separate subprocess, old v4 data, both deployment modes, cold recovery, and protocol simulation. It cannot replace real upstream, actual network, and production acceptance testing.
