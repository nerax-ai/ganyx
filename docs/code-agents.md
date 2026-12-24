# Optional review / fixbug application examples

These two examples are ordinary Agent definitions, not built-in platform types, business allowlists or a second workflow system. Models are still called through Synax; execution, permissions, native sub-Agents, Workers, artifacts and Gitea tools reuse existing services. Ordinary Agents do not load a Git executor when the examples are not installed.

## Security boundaries

The code inspector is a deployer-provided **trusted Worker**, not a sandbox. Inspection commands and approved patches can execute code as the Worker's operating-system identity. Grant access only to people authorized to use this execution environment and capable of reviewing patches; keep resources private or explicitly grant them to selected users, not ordinary untrusted users. Human approval is not code security certification and cannot automatically make malicious repositories, patches or dependencies safe. Real isolation and separate acceptance are still required before exposing low-trust code execution.

Tool ACLs, per-write approval and fixed repository and file scope are program constraints. Review methods, finding quality and “no issues” judgments in Agent instructions are not hard security policies. The examples do not provide automatic merging, promise that tests find every problem, or reproduce the old platform's finding memory, badges or all release policies.

## Prepare a fixed code inspector

The deployer creates a protected JSON file and passes it to `deploy/code-workspace.mjs` through fixed argv; do not pass this file as Agent input:

```json
{
  "repository": "https://git.example.com/team/service.git",
  "baseBranch": "main",
  "baseCommit": "0123456789abcdef0123456789abcdef01234567",
  "editableFiles": ["src/add.mjs"],
  "contextFiles": ["tests/check.mjs"],
  "checks": [
    { "name": "arithmetic regression", "file": "/usr/local/bin/node", "args": ["tests/check.mjs"] }
  ]
}
```

The URL, commit, files and Node path are examples and must be replaced with actual deployer-reviewed values. Only 40-character SHA-1-format commits are supported. baseBranch must still point to this commit or the operation is rejected; the deployer updates the policy. repository supports HTTPS without embedded credentials or an absolute local repository path explicitly supplied by the deployer. System/user Git configuration is not read, HTTP redirects are not followed and passwords are not requested interactively. For private HTTPS repositories, add `git: {credentialFile, caFile?}` to this policy; see [private HTTPS Git](controlled-execution.md#private-https-git) for structure and boundaries. Do not confuse a Gitea REST connection with Git push credentials.

editableFiles are existing regular files that may be modified; contextFiles provide additional read-only context, with at most 32 of each. Path segments accept alphanumeric characters, dots, hyphens and underscores and must start with an alphanumeric character or underscore. Hidden paths, traversal and caller-selected files are not accepted. The example does not support adding, deleting or renaming files, or changing file types or permissions. To support those operations, extend the optional application and its tests rather than the platform core. At most eight checks are allowed; each has a fixed absolute executable and argv, does not use a shell and cannot be overridden by the model.

Register the two `codeWorkspaceActions` actions in the existing Worker configuration and give them a separate Worker identity. The deployer still protects the configuration file, Token and code version; see [Worker](workers.md). After building:

```js
import { fileURLToPath } from 'node:url';
import { codeWorkspaceActions } from './dist/apps/server/src/code-agent-examples.js';
import { createProcessHandler } from './dist/apps/server/src/worker-process.js';
import { runWorker } from './dist/apps/server/src/worker-client.js';

// Use codeWorkspaceActions in the server's existing workers.actions configuration.
// Load workerToken from private configuration, not Agent or resource definitions or model context.
const handlers = Object.fromEntries(codeWorkspaceActions.map(action => [
  action.id,
  createProcessHandler({
    file: process.execPath,
    args: [fileURLToPath(new URL('./deploy/code-workspace.mjs', import.meta.url)),
      operatorApprovedPolicyFile, action.id],
    timeoutMs: 120000,
  }),
]));
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());
await runWorker({ url: platformOrigin, token: workerToken, handlers, signal: stop.signal });
```

The relative location above applies when the example script is in the repository root; for other deployments pass the actual absolute path. The Worker process does not inherit model or Gitea REST secrets. Git receives only separate transport configuration; check programs receive only a fixed base PATH and do not inherit Git credentials. Each check is limited to 30 seconds; the whole process is also limited by the Worker, parent Run and handler deadlines. Do not equate “environment secrets not passed” with filesystem or network isolation.

| Tool | Input | Result |
| --- | --- | --- |
| `inspect_code` | `{}` | `{baseCommit,baseBranch,files:{path:content}}`; reads fixed-revision context without writing refs |
| `test_and_push_patch` | `{baseCommit,patch}`, where patch is a unified diff | `{status,baseCommit,branch,commit,checks:[{name,exitCode,output}]}` |

The source worktree rejects symlinks and special files and is limited to 8192 entries and 64 MB; total context is limited to 48 KB. A patch is at most 64 KB and can modify only editableFiles. Check diagnostics contain actual stdout/stderr, retaining at most 4000 characters after replacing this workspace's absolute path, and continue through platform redaction of known credentials; this is not DLP for arbitrary secrets. Source and diagnostics are sent as tool results to the caller-selected model, and the deployer must approve this use of data.

A nonzero check returns `status: tests_failed`, the actual exit code and diagnostics, with null branch/commit and no commit or push. Publication is rejected if checks modify source, the index or HEAD, or create unignored new files. Only success creates a commit and pushes a new `ganyx/<uuid>` branch using create-only CAS; an empty expected ref cannot overwrite an existing branch. The original base branch is never the write target and no PR is created automatically.

Each call uses an independent temporary directory and process group provided by the existing handler; cancellation ends only after processes and directory are cleaned up. External writes already sent cannot be undone. A successful push with a lost receipt may leave a new branch and is not automatically retried. Check remote state before deciding what to do; do not rerun the whole round to eliminate uncertainty. Process groups cannot clean up daemon resources such as Docker; this example does not use Docker.

## Install ordinary resources and Agents

1. Create a repository resource with `defineGiteaTools({name:'repo', ...})`, selecting `getPullRequest`, `getPullRequestDiff`, `getIssue`, `commentIssue` and `createPullRequest`; do not select merge. Save, validate and publish through the existing resource API.
2. From the actual `/v1/extensions` catalog select the two tool contributions of `@ganyx-worker/actions` and `@ganyx-artifacts/storage/save_artifact`, then create and publish two ordinary Extension resources respectively. Do not hardcode the dynamic Worker Extension version.
3. Pass actual resource references to the authoring function:

```js
import { defineCodeAgents } from './dist/apps/server/src/code-agent-examples.js';

const { review, fixbug } = defineCodeAgents({
  repository: { id: repositoryResourceId, revision: repositoryRevision },
  workspace: { id: workspaceResourceId, revision: workspaceRevision },
  artifacts: { id: artifactResourceId, revision: artifactRevision },
});
// Call POST /v1/agents separately with {name:'review',definition:review} and
// {name:'fixbug',definition:fixbug}, then use the existing publish, model connection and instance binding flow.
```

Both definitions can be serialized to JSON and edited on the existing Agent page; the server need not execute user-uploaded TypeScript. The `repo` tool prefix is a convention for this application example, not a platform restriction. Each user binds their own model and Gitea REST credentials; sharing definitions does not share connections or Run reports.

Use the unified invocation API with `agent: 'review', input: {pullRequest: 7}` or `agent: 'fixbug', input: {issue: 8}`, or specify instanceId. See the [API](api.md) for named invocation and authentication. Ordinary default calls do not allow writes. To save artifacts, comment, push or create a PR, use a personal interactive Run with `approvalMode: 'interactive'` and approve each request. Application Tokens/Bots cannot approve on a person's behalf.

review uses two bounded native background sub-Agents to inspect the same PR. The parent Run waits for and combines actual results, rechecks the head, then saves a report and posts a comment. Sub-Agents inherit permissions, budgets and cancellation and do not recursively start a second layer of sub-Agents. review has no code workspace resource.

fixbug first reads the issue and fixed source and proposes a patch. Only after approval does it execute real checks and push a new branch; Gitea PR creation and private report saving require separate approvals. Failed checks must be reported as actual failures; “tool call completed” must not be described as a successful fix. The Gitea PR tool itself does not push code.

## Verification and remaining boundaries

`code-agent-examples.test.ts` uses real temporary repositories and a bare remote to verify that failed checks do not push, a correct patch passes real regression, the new branch and parent commit are correct, the base remains unchanged, path/mode/command overrides are rejected, checks that rewrite source are rejected, and cancellation cleans up.

`code-agent-native.test.ts` uses real Cortx/Synax, Hono Worker HTTP, local model/Gitea protocols and actual Git to verify that two sub-model requests are active concurrently, actual diff reading and result aggregation, default rejection, per-request approval, modification/testing/pushing/PR/artifacts, and that other users cannot approve or read reports. The PR protocol service checks that the commit already exists in the temporary remote; a hardcoded “tests passed” does not replace the actual command.

`private-git.test.ts` additionally verifies real local HTTPS/PAT fetching, new-branch push, the absence of credentials from check environment/configuration/results, and failure and cancellation cleanup.

These are migration examples and reproducible integration checks, not certification of code-fixing quality by an external real model. Raw Gitea events are integrated through the [separate channel adapter](channels.md#gitea-raw-repository-events); the event package's inputSchema differs from the explicit numbered calls here. An ordinary Agent application definition must read the payload; do not simply disable this example's strict input validation. Users enable [automatic failure notifications](business-connectors.md#automatic-platform-failure-notifications) on their own instances, independent of the examples or model notification tools. See the [controlled execution matrix](controlled-execution.md#optional-docker-execution) for actual optional Actions and Docker support and rejections; it does not imply this code example automatically uses Docker or supports every workflow.
