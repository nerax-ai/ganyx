# Bounded sub-agents

Agent definitions do not enable delegation by default. Expand “Bounded sub-agents” in the definition page to enable it, or set it in the definition:

```json
{
  "instructions": "Split independent checks when necessary, and wait for and summarize the actual results from sub-agents.",
  "inputSchema": { "type": "string" },
  "capabilities": ["tools"],
  "resources": [],
  "subAgents": { "maxCalls": 4, "maxConcurrent": 2 }
}
```

After saving and publishing, the user must still bind a model with tools capability to their own instance. Older published versions do not automatically gain delegation; editing a draft does not change active Runs. Omitting subAgents disables it. An empty object defaults to 4 total calls and 2 concurrent calls; the maximums are 8 total and 4 concurrent, and concurrency cannot exceed the total. This is neither an unlimited permission switch nor an arbitrary DAG or another execution engine.

## Execution and permissions

The platform exposes the native Cortx agent tool, with prompt, optional description and run_in_background parameters. The delegation prompt is limited to 16,000 UTF-8 bytes and the description to 256 characters; the same native tool call ID cannot be admitted twice. Foreground execution returns the child result. Background execution allows the main loop to continue, but the parent Run must wait for and summarize child results before completion; main text cannot mask a child failure as success. Calls are counted across the whole Run and completing a child does not restore the total allowance; concurrent capacity is released only after native host Effect cleanup.

Sub-agents use the same authorized model and user's credentials, selected resources, native role tool filtering and personal workspace. They cannot specify another owner, an arbitrary model or another person's connection, and do not recursively receive the agent tool. The native child loop uses a generic sub-agent system prompt and does not automatically copy all parent Agent role instructions; the parent supplies business context in the delegation prompt. Model instructions are not a permission boundary.

Delegated computation is explicitly authorized by the published definition and does not require approval for each call. Other write or destructive tools still use the native approval policy: deny by default; individual requests can be approved only by a personally logged-in user when this Run is explicitly interactive. An App Token or Bot cannot approve on a person's behalf. The platform does not enable full-access; the deployer must still review trusted code's sideEffects declaration, which is not an operating system sandbox.

Parent and child model calls share the Run's synchronized reserved budget; they do not each receive a separate budget. Missing usage or an interrupted stream is conservatively charged against the reservation. Resource and credential revocation, cancellation and timeout signals apply to every child execution, and a child loop cannot reset the parent Run deadline. Stopping a Run releases session and concurrency ownership only after native host, network and Effect cleanup. A process restart does not transparently replay child tasks; interrupted semantics still apply.

This is one level of native child execution within the same Run, not cross-principal delegation to an arbitrary platform Agent or a separate Worker queue. Future extensions must preserve the same permission and resource boundaries and must not bypass them through recursive HTTP calls.

## API and page

Continue to create executions through `/v1/runs`. SSE and history retain native agent_started, agent_progress and agent_completed events, and child_event stores native child events with childToolCallId and parentSessionId. Child events include actual text, model-returned thinking summaries and tool parameters/results. All are subject to the parent Run's authorization, redaction and event size limits; there is no separate child task table. The page groups by sub-agent without overwriting the main answer. For a completed Run after refresh, load events on demand: click “View events and details”, then expand the child execution to inspect persisted tool parameters, results and thinking summaries.

Local protocol tests cover model/tool credential isolation between two users, foreground and background execution, call and concurrency limits, a genuinely shared parallel budget, cancellation, timeout, revocation, default denial of writes and per-request approval. These establish the platform's contract with the native runtime, not acceptance of an external real model's delegation quality or efficiency.
