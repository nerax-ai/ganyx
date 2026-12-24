# Local acceptance coverage and unverified boundaries

This page maps requirements to runnable regression entry points. Do not treat protocol fixtures as certification of external services. Except for explicitly identified Docker tests, model, decision, Slack and Gitea upstreams use local protocol services and synthetic credentials; execution still passes through real Hono, SQLite, Cortx and Synax.

## Requirement coverage

### R17 Tool presentation declarations

`tool-presentation.test.ts` verifies metadata cloning for both tool authoring entry points, title limits, field descriptions and risks for all 14 K8s tools, exact Run version snapshots, catalog updates leaving history unchanged, compatibility with old Runs and total snapshot size limits. `kubernetes-write.test.ts` continues to use real Cortx and local protocols to verify unchanged final approval parameters, exactly one write after one approval, no writes on denial, cancellation, revocation or default denial, and independent sub-agent approvals; it also checks tool presentation snapshots for synthetic keys.

`tests/browser/tool-presentation.test.ts` covers nested and unknown fields, false/0/empty values, no default substitution for omitted parameters, fallback on ambiguous names, invalid or truncated JSON, static HTML escaping, raw parameter review, and the result field and denial result of native tool_result. Tool selection regression checks that Chinese labels do not change tool identity, version or side effects. Real API contract tests check the new catalog/Run contract; OpenAPI and page types are regenerated.

In this round, the built-in browser used an isolated temporary database and synthetic model/K8s protocol services to verify Chinese descriptions, risks and required parameters in the tool catalog, selecting and publishing an Agent, instance binding, Chinese write-operation parameter cards and raw JSON review, the result after approval, and pinned 0.3.0 semantics in history after refresh. A real cluster, external model, individual UI clicks for all 14 tools, and Linux/real Docker tests were not run and are not claimed as passed. Temporary services were stopped without modifying the user's existing test services. See [tool presentation declarations](tool-presentation.md) for the display protocol and author example.

Test paths without a directory are under `apps/server/src/`; read the assertions in each test file instead of inferring complete coverage from its name.

| Requirement | Implementation and local verification entry points | Explicit boundary |
| --- | --- | --- |
| R1 Engineering and runtime | Standalone npm installation on Node24; `config.test.ts`, `tests/built.test.mjs`; server/web builds | Node24 is the officially supported baseline; no certification of other Hono runtimes is inferred |
| R2 Identity and ownership | `identity.test.ts`, `platform.test.ts`, `management.test.ts` | Personal spaces and object authorization, not a complete enterprise directory or OIDC |
| R3 Definitions, publishing and instances | `platform.test.ts`, `connections.test.ts`, `invocation.test.ts` | Shared definitions do not share model keys; Project/Task is not mandatory |
| R4 Concurrency, budget and cancellation | `runs.test.ts`, `run-lifecycle.test.ts`, `model-budget.test.ts`, `sub-agents.test.ts` | One platform process; same-Session conflicts are explicitly rejected, not distributed scheduling |
| R5 Sharing and permissions | `platform.test.ts`, `management.test.ts`, `resources.test.ts`; browser two-user flow | Authors cannot read users' history or lend their private dependencies |
| R6 BYOK and model networking | `connections.test.ts`, `secrets.test.ts`, `http.test.ts`, `cortx-executor.test.ts` | Multiple protocols/self-hosted endpoints verified with local protocols; external model performance not accepted |
| R7 API, streaming and results | `api-contract.test.ts`, `run-api.test.ts`, `run-stream.test.ts`, `runs.test.ts`, `approvals.test.ts` | Disconnection does not cancel; restart interruption does not transparently resume; external side effects cannot be transactionally rolled back |
| R8 Authoring and resource reuse | `connector-native.test.ts`, `openapi-tools.test.ts`, `mcp-transport.test.ts`, `plugin-*.test.ts`, `extensions.test.ts` | Standard Plugins and trusted Extensions are separate; full compatibility with all third-party ecosystems is not claimed |
| R9 Versions, hot loading and revocation | `resources.test.ts`, `resource-runtime.test.ts`, `extension-hosts.test.ts`, `plugin-hooks.test.ts` | Unisolated low-trust code cannot execute; trusted code and same-origin Web are not sandboxes |
| R10 Limited decision guidance | `decision-guidance*.test.ts`, `invocation.test.ts`, `decision-benchmark.test.ts` | Pre-labeled samples and direct/rule controls do not prove real Jev improves quality or reduces cost |
| R11 Channels, human gates and child execution | `channels.test.ts`, `slack.test.ts`, `gitea.test.ts`, `approvals.test.ts`, `sub-agents.test.ts` | A real Slack workspace is not certified; Bots and application Tokens cannot approve for individuals |
| R12 Optional legacy capability adapters | `workers.test.ts`, `worker-process.test.ts`, `worker-*.test.ts`, `code-agent-native.test.ts`, `private-git.test.ts`, `tests/docker-actions.test.ts` | The [controlled execution matrix](controlled-execution.md) defines support; compatibility with all Actions, images or legacy workflows is not promised |
| R13 Management pages | `tests/browser/*.test.ts`, `tests/browser/check.mjs`; check actual page calls against OpenAPI | Successful call coverage is not certification of all parameter combinations, accessibility or security |
| R14 Installation and operations | `deployment.test.ts`, `distribution.test.ts`; [installation and recovery](deployment.md), [API](api.md), [distribution review](distribution.md) | Not released; no formal cross-version production migration or master-key rotation tool yet |
| R15 Personal environments and secure tool binding | `environments.test.ts`, `kubernetes-extension.test.ts`, `resources.test.ts`, contract tests and `tests/built.test.mjs`; [environments](environments.md) | The core stays generic; K8s is an optional trusted Extension. There is no untrusted-code sandbox or guarantee of detecting unknown secrets in arbitrary logs |
| R16 K8s tool selection and individual write approval | `kubernetes-write.test.ts`, `approvals.test.ts`, `tests/browser/tool-selection.test.ts`, `tests/browser/approval-targets.test.ts`; [tools and permissions](environments.md) | Fixed operations, not arbitrary kubectl/shell/apply; synthetic K8s protocol verification is not real cluster certification, and existing read-only connections do not automatically authorize writes |

## Current verification sources

### R15 local incremental acceptance

New code in this round was verified on macOS Node25.6.1; prior Node24/Linux conclusions are not extended to this code. Of 323 backend and contract tests, 316 passed and 7 optional tests were skipped; 21 page unit tests passed; of 9 built-artifact tests, 8 passed and 1 optional test was skipped. Type checking, both builds, OpenAPI/page type generation and diff checks passed. The frontend build still reported an approximately 506 kB chunk size warning.

New regression coverage includes cross-user environment and connection isolation; only notes entering the model; tool-specific configuration and secrets excluded from model input, events and persistent history; pinned environment versions; revocation and cancellation during a Run; declarative connection fields and UTF-8 secret size limits; connection metadata for independently packaged tools; discovery of one's own private published tools; K8s queries limited to fixed GET/resources/namespaces; acceptance of a self-signed CA and rejection of an unknown CA; and v1→v2 upgrades with old data and ciphertext. Incompatible development v1 databases are rejected before migration rather than partially upgraded.

The built-in browser used isolated local protocol services and synthetic credentials to accept connections, resource publishing, environment binding, instance selection, three dialogue turns in one session, incremental display, context retained after refresh, Markdown tables/code blocks and environment deactivation/no-value audit. The browser fixture started before the fix for discovering one's own private resources; a separate regression test proves that fix, and browser acceptance after restart is not claimed. The new final flow in the repository's standalone browser script was not run in this round; page tests did not replace its full coverage requirement. A real cluster, external model, Docker, Linux and Node24 were not reaccepted for this increment, and no production data was touched.

### Historical Node24/Linux baseline

Historical checks do not certify this public snapshot.

The same baseline's browser flow covered 72 page API operations, 3 signed Webhook protocol endpoints and 31 combined assertions. Webhooks are not page buttons; model/chat upstreams remained local protocol services. Original logs and hashes are retained in task evidence; test credentials and temporary runtime data were not added to the repository.

Three delivery regressions were added: original ciphertext connections remain usable after shutdown and whole-directory backup/restore; unknown database versions are rejected and can be rolled back from an independent complete snapshot; and 13 internal archives match provenance and lockfiles. These three tests at exact commit `b39d07fdbc6385c3438274020103102d7bd4f080` passed on Mac Node24 and approved isolated Linux Node24.19.0. The Linux follow-up used a digest-pinned image, a new task directory and a network-disabled container, with task-specific npm cache and image-provided headers for standalone `npm ci --offline`; it did not copy Mac node_modules, mount the Docker socket or modify shared toolcache. Page unit tests 18/18, type checking, both builds and API generation consistency also passed. This follow-up covered only the stated scope, not a rerun of the full backend or real Docker tests; production execution code remained at the baseline above.

## Reruns and external acceptance

See [development](development.md) for basic commands. Default CI does not include the optional legacy Actions engine, Bun client fixture or Docker socket; a skip means only that a test was not run, not that it passed. For full legacy Actions verification, the deployer must supply a reviewed engine, dedicated temporary fixtures and runtime, then follow [controlled execution](controlled-execution.md). Do not download unpinned remote code or reuse existing service secrets merely to complete tests.

Verify Linux builds using the test results for the exact commit. Real external model/Jev evaluation requires an approved test account, representative samples and a call budget; Slack requires a separate test workspace. Before distributing builds, check the [bundled licenses and notices](distribution.md) for the exact artifacts. Without these conditions, retain the uncertified conclusion; do not automatically incur charges, read old service keys, choose a license or publish.
