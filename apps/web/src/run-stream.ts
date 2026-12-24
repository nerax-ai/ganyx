import { errorSchema, type RunEvent } from "@ganyx/contracts";
import { RequestError } from "./api";
import { LocalizedError, translate } from "./i18n";
import { EventDecoder, appendEvent } from "./run-state";

export async function consumeRunEvents(
  response: Response,
  runId: string,
  initial: readonly RunEvent[],
  publish: (events: readonly RunEvent[]) => void,
): Promise<readonly RunEvent[]> {
  if (!response.ok) {
    const error = errorSchema.safeParse(
      await response.json().catch(() => undefined),
    );
    throw new RequestError(
      response.status,
      error.success ? error.data.error.code : "stream_failed",
      error.success
        ? error.data.error.message
        : translate("en", "error.streamHttp", { status: response.status }),
      error.success ? undefined : "error.streamHttp",
      { status: response.status },
    );
  }
  if (
    !response.headers.get("content-type")?.startsWith("text/event-stream") ||
    !response.body
  )
    throw new LocalizedError("error.invalidStream");
  const reader = response.body.getReader(),
    decoder = new EventDecoder();
  let events = initial;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        decoder.finish();
        return events;
      }
      for (const frame of decoder.push(chunk.value)) {
        const value: unknown = JSON.parse(frame.data);
        if (frame.event === "subscription_error") {
          const error = errorSchema.safeParse(value);
          throw new RequestError(
            403,
            error.success ? error.data.error.code : "subscription_error",
            error.success ? error.data.error.message : translate("en", "error.streamPermission"),
            error.success ? undefined : "error.streamPermission",
          );
        }
        const next = appendEvent(events, value, runId);
        if (next.length > 4096) throw new LocalizedError("error.tooManyEvents");
        if (next !== events) {
          events = next;
          publish(events);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
