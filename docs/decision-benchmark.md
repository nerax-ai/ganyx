# Comparing direct, rules-based and bounded decisions

`npm run benchmark:decisions` is a developer tool that compares three paths over the same pre-labeled tasks using the existing HTTP API, without adding a platform scheduler:

- `direct`: always use `directInstanceId`.
- `rules`: match the explicit `context` against case-sensitive substrings in order; use the first match, or `directInstanceId` if none matches.
- `decision`: use the existing `selection` to choose among candidate instances; fallback is allowed only when `fallbackInstanceId` is explicitly configured.

Each trial creates a separate Session and submits one Run. The order of the three modes rotates by sample and repetition; this is not a concurrent load test. Keep Agents, instances and connections unchanged during the comparison. The report records the actual versions and connection credential configuration versions. Original Run history is retained, and sessions are not automatically deleted.

## Preparation

Use a separate test account and reviewed Agents and tools. Each Run explicitly uses `approvalMode: deny` and does not approve write operations. **This is not a dry run or a sandbox**: authorized tools, trusted Hooks and code can still have external side effects. Do not benchmark production write actions.

The three-path comparison requires a deployment with the decision service enabled; ordinary explicit calls still do not depend on decisions. Obtain a Bearer Token through the normal authentication flow, then read `GET /v1/decision-policy`. Manually review the provider, endpoint, data sharing and cost descriptions, and put the agreed policy ID in a private configuration outside the repository:

```json
{
  "origin": "https://ganyx.example.com",
  "instanceIds": ["inst_general", "inst_math"],
  "directInstanceId": "inst_general",
  "rules": [{"includes": "sum", "instanceId": "inst_math"}],
  "consent": {"policyId": "replace-with-the-current-agreed-policy-id", "dataSharing": true, "cost": true},
  "samples": [
    {"id": "uppercase", "input": "Convert hello to uppercase and return only the result", "context": "text conversion", "expected": {"text": "HELLO"}},
    {"id": "sum", "input": "What is 2 + 3? Return only the number", "context": "sum", "expected": {"text": "5"}}
  ],
  "repetitions": 1,
  "maxTotalTokens": 1024,
  "timeoutMs": 30000,
  "requestTimeoutMs": 10000,
  "currency": "USD"
}
```

Replace the instance IDs with real ones and ensure input conforms to the candidate Agent schemas. Label expected results before execution; do not change them after seeing answers. Supply the Token only through the private process environment variable `GANYX_BENCHMARK_TOKEN`, not in configuration or command arguments:

```sh
npm run --silent benchmark:decisions -- /absolute/private/benchmark.json --allow-model-calls
```

Execution requires `--allow-model-calls`, even for a local service. At most 100 samples and 10 repetitions per sample are allowed, with three modes per repetition; confirm the total number of calls before execution. The origin must use HTTPS; plaintext HTTP is permitted only for loopback. URL credentials, subpaths, queries and redirects are rejected. Request and response sizes and timeouts are bounded. If the policy changes, the request is rejected before calling the model; the new policy is not automatically accepted.

Context is used only for rules and decisions. Input goes to the Agent and is not automatically sent to the decision service. Expected results are scored locally and are not sent to the model. Existing platform permissions and redaction still govern the sharing of candidate descriptions.

## Understanding the report

Use `--silent` to keep npm's command banner out of standard output. Standard output is `ganyx.decision-benchmark/v1` JSON containing the configuration hash, policy ID, facts for each trial and summaries by mode.

- Correct: the Run must have succeeded and text must be **exactly equal** to expected.text. Alternatively, `expected: {"output": <JSON>}` compares structural equality; object field order does not matter, and a missing output is not equal to null.
- Wrong answers, failures, rejected requests and uncertain outcomes are not correct. Neither confidence nor succeeded replaces the task success rate.
- successRate = correct trials / attempted trials. Also inspect complete, attempted and planned; do not treat a report stopped early as a conclusion about the full dataset.
- p50Ms/p95Ms use the nearest-rank method and include all attempted successful, failed and uncertain trials. Timing runs from before submission until a terminal state or completion of exceptional cleanup, including selection, model, tools and HTTP polling waits; it is not pure model inference time. Gaps between repetitions are excluded.
- Task bodies, context, expected and actual answers, raw errors and Tokens are not output. Run and Session IDs are for the owner's later investigation; do not write full requests to public CI for debugging.

Optional prices are configured by **connection ID**, not model name. The following illustrates the format and is not a provider quote:

```json
{
  "connectionPrices": {
    "conn_general": {"inputPerMillion": 1, "outputPerMillion": 2},
    "conn_math": {"inputPerMillion": 3, "outputPerMillion": 4}
  },
  "decisionPrice": {"inputPerMillion": 5, "outputPerMillion": 6}
}
```

Cost is estimated from returned input/output tokens and caller-declared prices per million tokens. It is **not a bill or a hard cost cap** and excludes non-token charges. `usage.estimated` remains set for usage conservatively estimated by the platform. Missing usage or prices are recorded as null, not treated as free. If decision usage is missing during fallback, the total cost remains unknown even when model cost is known. Direct and rules modes do not call the decision service, so decision cost is 0. If a component is unknown in any attempted record, its aggregate and the total cost are also unknown; trials that have not started are not counted as 0.

## Errors and cancellation

A rejected request, lost POST connection or invalid receipt stops subsequent trials. The tool does not automatically retry, repeat a decision or switch instances. Although each trial has a separate idempotency key, replaying a request without a Run receipt cannot establish whether a charge has already occurred.

If polling a known Run fails, times out or receives SIGINT/SIGTERM, the tool only attempts to cancel that same Run and waits up to another 5 seconds. `cleanup=terminal` is recorded only after a terminal state is actually received; otherwise cleanup is `uncertain`, and resources cannot be claimed to have been cleaned up. Without a Run ID, cancellation by ID is impossible; investigate the owner's history. The platform's own Run timeout still applies. External side effects that have already occurred cannot be undone.

A complete execution exits with code 0 even if a baseline has wrong answers. Early termination or configuration/admission failure exits with code 1. The report retains attempted records; do not blindly rerun paid samples.

## Local reproduction and limitations

```sh
node --import tsx --test apps/server/src/decision-benchmark.test.ts
```

The test uses dynamic ports, a temporary database, synthetic credentials, real HTTP, Cortx Runtime, Synax Chat Provider and a native Jev protocol client. Deterministic services simulate general and math capabilities; three pre-labeled tasks check accuracy, p50/p95, separate token costs and failure/cleanup semantics.

This is **a proof of the benchmark method and integration path, not an evaluation of real model performance**. Evaluating real external performance requires an authorized account, representative tasks and multiple repetitions. Fixed answers, low local latency and synthetic costs must not be presented as real Jev advantages.
