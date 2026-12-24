# Ganyx

Ganyx is a general-purpose multi-user Agent platform based on Nerax, Synax and Cortx, designed for self-hosting.

Submit JSON tasks by Agent name or personal instance and receive synchronous results, asynchronous Runs or SSE streams. Multiple instances of the same Agent can work in parallel without a Project/Task hierarchy.

Implemented capabilities include multi-user login and permissions, Agent discovery and immutable publishing, personal BYOK, multiple instances and sessions, incremental text/thinking/tool events, cancellation, budgets and idempotency, human approval, private artifacts, bounded sub-Agents, HTTP/OpenAPI/MCP, restricted portable/Codex/Claude Plugins and trusted native Extension/Web/command/workspace hot reload, as well as Webhook/Slack/Gitea, an optional Worker/CLI/Actions subset and a React administration UI. Decisions can be disabled and a Jev account is not mandatory; ordinary Agents do not depend on Git or Docker.

This is a source preview, not a certified hosted deployment.

## Deployment extensions

The core runs without external modules. To install a trusted extension, build it
separately and point `GANYX_EXTENSION_MODULE` at its absolute local entry path.
Keep it outside the source tree and generated output: rebuilding replaces the
built-in extension directory. See [native extensions](docs/resources.md).

## Stack and directories

- `apps/server`: Hono + TypeScript, Node.js 24 LTS, SQLite platform storage.
- `apps/web`: React + TypeScript + UnoCSS `presetWind3` + Base UI, built with Vite.
- `packages/contracts`: Zod contracts shared by frontend and backend, independent of the server database and secrets.
- `migration/platform/before`: the initial database schema.

Ganyx manages users, Agent publications and instances, invocation authorization and channels; Cortx handles execution and sessions, Synax handles model access, and Nerax handles trusted code Extensions. There is no separate Agent Loop, SkillPack or workflow engine.

[Personal environments and secure tool connections](docs/environments.md) allow the same tools to be reused across users and clusters, distinguishing model-readable material, tool-only text and encrypted secrets. An optional K8s Extension provides 14 selectable tools, read-only by default; writes require explicit authorization and per-request approval, without starting another tool HTTP service.

## Local development

Node.js 24 LTS and npm 10+ are required. The basic service does not require Bun, Docker, Redis or private Git credentials. Select the Node version with `.nvmrc`. Internal framework archives are included in the repository; see `apps/server/vendor/provenance.json` for provenance and digests and the [license notes](docs/distribution.md) for distribution authorization.

First create a data directory outside the repository with mode 0700 and a separate 32-byte binary master key with mode 0600. Use `apps/server/.env.example` to fill in a private configuration file outside the repository. Create the master key only once; do not regenerate it on restart. See [installation and operations](docs/deployment.md) for detailed steps. Configuration is not automatically loaded from `.env`; Node's native env-file can be used:

```sh
npm ci
node --env-file=/absolute/private/ganyx.env --import tsx --watch apps/server/src/server.ts
```

In another terminal:

```sh
npm run dev:web
```

The server defaults to `http://127.0.0.1:3090` and the UI to `http://127.0.0.1:5180`; use the UI origin for `GANYX_PUBLIC_ORIGIN` in development. The UI proxies `/v1`, `/health`, `/webhooks` and `/openapi.json`. If a port is occupied, choose another and update the proxy configuration; do not stop other projects.

[Platform management and shared models](docs/platform-management.md): explicitly designate the first administrator and access management from the personal menu in the same Web UI. Synax is embedded by default; a separately managed Synax can also be connected. Administrators configure model groups and grant access by account; existing and new personal connections remain available.

Initial registration requires explicitly enabling `GANYX_REGISTRATION_ENABLED=true`; there is no default account or model key. After login, create a personal model connection and Agent, publish the Agent and establish a personal default instance to use it from the UI. For business integration, bind instances and issue Tokens under Applications, isolating history by external user and session ID; see [applications and review](docs/web.md#sessions-applications-and-review). The following direct-connection example is compatible with older clients:

```http
POST /v1/runs
Authorization: Bearer <direct-connection Token created on the integration page>
Content-Type: application/json
Idempotency-Key: unique-business-request

{"agent":"alice/ops","input":{"prompt":"Check service status"},"waitMs":30000}
```

`input` must satisfy the Agent's schema. HTTP 200/202 only means a Run was returned or accepted; check `status` for business success. The same Run can be queried, subscribed to and canceled; see the [API](docs/api.md). The platform status in `GET /health` is `stage: platform`, but does not prove model or channel availability.

```sh
npm test
npm run test:web
npm run typecheck
npm run build
npm run test:build
```

Build output is in `dist/apps/server/src`, `dist/migration`, `dist/deploy` and `dist/web`. In production use `node --env-file=/absolute/private/ganyx.env dist/apps/server/src/server.js`; deployment also requires the corresponding workspace and production dependencies installed with `npm ci --omit=dev`. SQLite/Argon2 native modules cannot be copied across operating systems or CPUs; a local build toolchain is required when prebuilt binaries are unavailable.

The backend does not automatically serve static pages. Use a same-origin HTTPS reverse proxy for the UI and API, with SSE buffering disabled. Do not use the Vite development server as a production deployment. See [installation and operations](docs/deployment.md) for backup, recovery and upgrades. Browser and optional Actions/Docker checks are covered in [development](docs/development.md) and [controlled execution](docs/controlled-execution.md); skips due to missing optional environments do not count as passes.

## Runtime boundaries

Hono handles HTTP routing and middleware; the Node adapter is used only at the startup entry point. Core services do not depend on Hono Context. Public interfaces follow standard HTTP/OpenAPI/SSE and do not force callers to use a particular client.

The currently supported target is Node.js 24 LTS; Hono support for other runtimes does not imply Ganyx has passed acceptance on all of them. SQLite uses better-sqlite3, passwords use node-argon2 with Argon2id PHC format, and credential encryption continues to use node:crypto. There is no second runtime/database adapter framework, and Web framework plugins are not equivalent to Nerax Extensions or Cortx Plugins.

## Status and boundaries

The first version supports only one platform service process managing one SQLite database. Trusted code, CLI, Docker and the same-origin Web UI are not sandboxes for malicious code; arbitrary code upload and execution is not open to ordinary users.

- [Resources and authoring](docs/resources.md), [Web UI](docs/web.md), [security](docs/security.md).
- [Channels](docs/channels.md), [sub-Agents](docs/sub-agents.md), [Workers](docs/workers.md), [artifacts](docs/artifacts.md).
- [Business connectors](docs/business-connectors.md), [code Agent examples](docs/code-agents.md), [decision benchmark](docs/decision-benchmark.md).
- [Requirements coverage and verification boundaries](docs/verification.md).

## Contributing

See the [contribution guide](CONTRIBUTING.md) for language, commit, and release conventions.

## License and reporting

[MIT](LICENSE) for original code. See [third-party notices](THIRD_PARTY.md), [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md).
