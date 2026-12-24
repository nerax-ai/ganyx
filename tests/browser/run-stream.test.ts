import test from "node:test";
import assert from "node:assert/strict";
import { chinese } from '../../apps/web/src/i18n';
import { consumeRunEvents } from "../../apps/web/src/run-stream";

const frame = (sequence: number) =>
  `id: ${sequence}\nevent: text_delta\ndata: ${JSON.stringify({ runId: "one", sequence, type: "text_delta", data: { delta: chinese['shell.platformOverview'] }, timestamp: sequence })}\n\n`;
test("run stream publishes chunks before EOF and resumes using the last verified sequence", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  const observed: number[] = [];
  const pending = consumeRunEvents(
    new Response(body, { headers: { "content-type": "text/event-stream" } }),
    "one",
    [],
    (events) => observed.push(events.length),
  );
  controller.enqueue(new TextEncoder().encode(frame(1)));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(observed, [1]);
  controller.enqueue(new TextEncoder().encode(frame(2)));
  controller.close();
  const events = await pending;
  assert.equal(events.length, 2);
  const replay = await consumeRunEvents(
    new Response(frame(2) + frame(3), {
      headers: { "content-type": "text/event-stream" },
    }),
    "one",
    events,
    () => {},
  );
  assert.equal(replay.length, 3);
});
test("subscription errors, wrong response type and missing sequences are not successful EOF", async () => {
  await assert.rejects(
    consumeRunEvents(
      new Response(
        'event: subscription_error\ndata: {"error":{"code":"denied","message":"Access revoked"}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      ),
      "one",
      [],
      () => {},
    ),
    /Access revoked/,
  );
  await assert.rejects(
    consumeRunEvents(new Response("{}"), "one", [], () => {}),
    /event stream/,
  );
  await assert.rejects(
    consumeRunEvents(
      new Response(frame(2), {
        headers: { "content-type": "text/event-stream" },
      }),
      "one",
      [],
      () => {},
    ),
    /events are missing/,
  );
});
