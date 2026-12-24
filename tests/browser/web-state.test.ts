import assert from "node:assert/strict";
import { test } from "node:test";
import { chinese } from "../../apps/web/src/i18n";
import {
  EventDecoder,
  appendEvent,
  runPresentation,
  parseRoute,
  submissionIdentity,
  pendingInteraction,
  isSendShortcut,
} from "../../apps/web/src/run-state";

test("Enter sends, but newline, input methods and modified keys do not", () => {
  const enter = { key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, keyCode: 13 };
  assert.equal(isSendShortcut(enter), true);
  for (const modifier of ["shiftKey", "altKey", "ctrlKey", "metaKey", "isComposing"])
    assert.equal(isSendShortcut({ ...enter, [modifier]: true }), false);
  assert.equal(isSendShortcut({ ...enter, keyCode: 229 }), false);
  assert.equal(isSendShortcut({ ...enter, key: "a" }), false);
});

test("an unconfirmed Run submission retains its key until its body changes or it succeeds", () => {
  const body = { instanceId: "mine", input: { prompt: "check status" } };
  const first = submissionIdentity(undefined, body);
  assert.equal(submissionIdentity(first, structuredClone(body)), first);
  assert.notEqual(
    submissionIdentity(first, { ...body, input: { prompt: "another task" } })
      .key,
    first.key,
  );
  assert.notEqual(submissionIdentity(undefined, body).key, first.key);
});

const event = (sequence: number, type: string, data: unknown) => ({
  sequence,
  type,
  data,
  runId: "run-one",
  timestamp: sequence,
});

test('native child activity stays grouped under its parent instead of overwriting the main answer', () => {
  const view = runPresentation([
    event(1, 'agent_started', { toolCallId: 'child-one', description: chinese['shell.platformOverview'], isBackground: true }),
    event(2, 'child_event', { childToolCallId: 'child-one', event: { type: 'text', content: 'child output' } }),
    event(3, 'child_event', { childToolCallId: 'child-one', event: { type: 'tool_use', toolCall: { toolCallId: 'status', toolName: 'read_status', input: { namespace: 'dev' } } } }),
    event(4, 'agent_completed', { toolCallId: 'child-one', output: 'child output', iterations: 2, toolCallCount: 1 }),
    event(5, 'text', { content: 'main answer' }),
  ]);
  assert.equal(view.text, 'main answer');
  assert.equal(view.children.length, 1);
  assert.equal(view.children[0]?.status, 'completed');
  assert.equal(view.children[0]?.description, chinese['shell.platformOverview']);
  assert.equal(view.children[0]?.output, 'child output');
  assert.equal(view.children[0]?.events.length, 2);
  assert.equal(view.tools.length, 0);
});

test("pending approval follows durable events and cannot reappear after an answer or terminal Run", () => {
  const request = {
    requestId: "approval-one",
    kind: "approval" as const,
    prompt: "Allow?",
    createdAt: 1,
    expiresAt: 1000,
  };
  const requested = event(1, "interaction_requested", request);
  assert.deepEqual(pendingInteraction([requested]), request);
  assert.deepEqual(pendingInteraction([], request), request);
  assert.equal(
    pendingInteraction([
      requested,
      event(2, "interaction_answer_submitted", {
        requestId: request.requestId,
      }),
    ]),
    undefined,
  );
  assert.equal(
    pendingInteraction(
      [requested, event(2, "failed", { status: "failed" })],
      request,
    ),
    undefined,
  );
  assert.deepEqual(
    pendingInteraction([
      requested,
      event(2, "interaction_closed", { requestId: "different" }),
    ]),
    request,
  );
});

test("SSE decoding preserves UTF-8, CRLF, multiline data and event boundaries across arbitrary chunks", () => {
  const decoder = new EventDecoder();
  const bytes = new TextEncoder().encode(
    `: heartbeat\r\n\r\nevent: text_delta\r\nid: 1\r\ndata: {"delta":\r\ndata: ${JSON.stringify(chinese['shell.platformOverview'])}}\r\n\r\n`,
  );
  const frames = [];
  for (const byte of bytes)
    frames.push(...decoder.push(new Uint8Array([byte])));
  frames.push(...decoder.finish());
  assert.deepEqual(frames, [
    { event: "text_delta", id: "1", data: `{"delta":\n${JSON.stringify(chinese['shell.platformOverview'])}}` },
  ]);
  assert.throws(
    () =>
      new EventDecoder(16).push(
        new TextEncoder().encode("data: " + "x".repeat(17)),
      ),
    /exceeds the limit/,
  );
});

test("replay deduplicates exact events, rejects cross-Run frames and does not hide gaps", () => {
  const first = event(1, "running", { status: "running" });
  const events = appendEvent([], first, "run-one");
  assert.equal(appendEvent(events, first, "run-one"), events);
  assert.throws(
    () =>
      appendEvent(
        events,
        { ...first, runId: "run-other", sequence: 2 },
        "run-one",
      ),
    /does not match/,
  );
  assert.throws(
    () =>
      appendEvent(events, event(3, "text_delta", { delta: "lost" }), "run-one"),
    /events are missing/,
  );
});

test("thinking and tool details survive completion without doubling the final text", () => {
  const events = [
    event(1, "thinking_delta", { delta: "checking" }),
    event(2, "text_delta", { delta: "hello" }),
    event(3, "text", { content: "hello" }),
    event(4, "tool_start", { toolName: "status", args: { namespace: "dev" } }),
    event(5, "succeeded", { status: "succeeded" }),
  ];
  const view = runPresentation(events, "hello");
  assert.equal(view.text, "hello");
  assert.equal(view.thinking, "checking");
  assert.equal(view.tools.length, 1);
  assert.deepEqual(view.tools[0]!.data, {
    toolName: "status",
    args: { namespace: "dev" },
  });
});

test("native tool results retain their originating tool renderer without changing event data", () => {
  const events = [
    event(1, "tool_use", {
      type: "tool_use",
      toolCall: {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "inspect",
        input: {},
      },
    }),
    event(2, "tool_result", {
      type: "tool_result",
      toolCallId: "call-1",
      result: { healthy: true },
    }),
  ];
  const view = runPresentation(events);
  assert.equal(view.toolNames.get("call-1"), "inspect");
  assert.equal(view.tools[1], events[1]);
});

test("navigation has no task/project layer and round-trips encoded identifiers", () => {
  assert.equal(parseRoute("").page, "runs");
  assert.equal(parseRoute("#/applications/review?tab=pending").page, "applications");
  assert.equal(parseRoute("#/history").page, "history");
  const route = parseRoute("#/runs?instance=one&session=session%2Fone");
  assert.equal(route.page, "runs");
  assert.equal(route.query.get("session"), "session/one");
  assert.equal(parseRoute("#/agents/agent%20one").id, "agent one");
  assert.equal(parseRoute("#/not-a-page").page, "not-found");
  assert.equal(parseRoute("#/agents/%E0%A4%A").page, "not-found");
});
