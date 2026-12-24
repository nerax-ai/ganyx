import {
  runEventSchema,
  runInteractionSchema,
  type Run,
  type RunEvent,
  type RunInteraction,
} from "@ganyx/contracts";
import { LocalizedError } from "./i18n";

export const labels: Record<Run["status"], string> = {
  queued: "Queued",
  running: "Running",
  succeeded: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

export interface EventFrame {
  event: string;
  id?: string;
  data: string;
}
export class EventDecoder {
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  #buffer = "";
  constructor(readonly limit = 4_000_000) {}
  push(bytes: Uint8Array): EventFrame[] {
    this.#buffer += this.#decoder.decode(bytes, { stream: true });
    if (this.#buffer.length > this.limit) throw new LocalizedError("error.eventLimit");
    const frames: EventFrame[] = [];
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(this.#buffer))) {
      const lines = this.#buffer.slice(0, boundary.index).split(/\r?\n/);
      this.#buffer = this.#buffer.slice(boundary.index + boundary[0].length);
      let event = "message",
        id: string | undefined;
      const data: string[] = [];
      for (const line of lines) {
        if (!line || line.startsWith(":")) continue;
        const index = line.indexOf(":"),
          field = index < 0 ? line : line.slice(0, index);
        const value = index < 0 ? "" : line.slice(index + 1).replace(/^ /, "");
        if (field === "event") event = value;
        if (field === "id") id = value;
        if (field === "data") data.push(value);
      }
      if (data.length)
        frames.push({
          event,
          ...(id === undefined ? {} : { id }),
          data: data.join("\n"),
        });
    }
    return frames;
  }
  finish(): EventFrame[] {
    this.#buffer += this.#decoder.decode();
    if (this.#buffer.trim() && !this.#buffer.startsWith(":"))
      throw new LocalizedError("error.incompleteStream");
    this.#buffer = "";
    return [];
  }
}

export function appendEvent(
  events: readonly RunEvent[],
  value: unknown,
  runId: string,
): readonly RunEvent[] {
  const event = runEventSchema.parse(value);
  if (event.runId !== runId) throw new LocalizedError("error.wrongRun");
  const cursor = events.at(-1)?.sequence ?? 0;
  if (event.sequence <= cursor) return events;
  if (event.sequence !== cursor + 1)
    throw new LocalizedError("error.missingEvents");
  return [...events, event];
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export function pendingInteraction(
  events: readonly RunEvent[],
  initial?: RunInteraction,
) {
  let pending = initial;
  for (const event of events) {
    if (event.type === "interaction_requested")
      pending = runInteractionSchema.safeParse(event.data).data;
    if (
      [
        "interaction_closed",
        "interaction_answer_submitted",
        "interaction_answered",
      ].includes(event.type) &&
      record(event.data).requestId === pending?.requestId
    )
      pending = undefined;
    if (
      ["succeeded", "failed", "cancelled", "interrupted"].includes(event.type)
    )
      pending = undefined;
  }
  return pending;
}
export function runPresentation(
  events: readonly RunEvent[],
  finalText?: string,
) {
  let text = "",
    thinking = "";
  const tools: RunEvent[] = [],
    toolNames = new Map<string, string>();
  const children = new Map<string, { id: string; description: string | undefined; isBackground: boolean; status: 'running' | 'completed' | 'error'; output: string; events: RunEvent[] }>();
  for (const event of events) {
    const data = record(event.data);
    if (['agent_started', 'agent_completed', 'child_event'].includes(event.type)) {
      const id = event.type === 'child_event' ? data.childToolCallId : data.toolCallId;
      if (typeof id === 'string') {
        const child = children.get(id) ?? { id, description: undefined, isBackground: false, status: 'running', output: '', events: [] };
        if (event.type === 'agent_started') {
          child.description = typeof data.description === 'string' ? data.description : undefined;
          child.isBackground = data.isBackground === true;
        } else if (event.type === 'agent_completed') {
          child.status = data.isError ? 'error' : 'completed';
          child.output = typeof data.output === 'string' ? data.output : '';
        } else child.events.push({ ...event, type: String(record(data.event).type ?? 'child_event'), data: data.event });
        children.set(id, child);
      }
    }
    if (event.type === "text_delta" && typeof data.delta === "string")
      text += data.delta;
    if (event.type === "text" && typeof data.content === "string")
      text = data.content;
    if (event.type === "thinking_delta" && typeof data.delta === "string")
      thinking += data.delta;
    if (event.type === "thinking" && typeof data.content === "string")
      thinking = data.content;
    if (event.type.startsWith("tool")) {
      const call = record(data.toolCall);
      if (
        typeof call.toolCallId === "string" &&
        typeof call.toolName === "string"
      )
        toolNames.set(call.toolCallId, call.toolName);
      if (
        typeof data.toolCallId === "string" &&
        typeof data.toolName === "string"
      )
        toolNames.set(data.toolCallId, data.toolName);
      tools.push(event);
    }
  }
  return { text: finalText ?? text, thinking, tools, toolNames, children: [...children.values()] };
}
export const activeRun = (status: string) =>
  status === "queued" || status === "running";
export function submissionIdentity(
  previous: { body: string; key: string } | undefined,
  input: unknown,
) {
  const body = JSON.stringify(input);
  return previous?.body === body
    ? previous
    : { body, key: crypto.randomUUID() };
}
export function parseRoute(hash: string) {
  try {
    const url = new URL(
      hash.replace(/^#/, "") || "/runs",
      "http://ganyx.local",
    );
    const [page = "agents", encoded, extra] = url.pathname
      .replace(/^\//, "")
      .split("/");
    const valid =
      [
        "agents",
        "discover",
        "runs",
        "applications",
        "history",
        "resources",
        "resource",
        "connections",
        "access",
        "settings",
        "profile",
        "admin",
      ].includes(page) && !extra;
    return {
      page: valid ? page : "not-found",
      id: encoded ? decodeURIComponent(encoded) : undefined,
      query: url.searchParams,
    };
  } catch {
    return { page: "not-found", id: undefined, query: new URLSearchParams() };
  }
}
export const formatJson = (value: unknown) =>
  JSON.stringify(value, null, 2) ?? "";
export const parseJson = (value: string, label: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    throw new LocalizedError("error.invalidJson", { label });
  }
};
export function isSendShortcut(event: Pick<KeyboardEvent,
  "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey" | "isComposing" | "keyCode"
>): boolean {
  return event.key === "Enter" && !event.shiftKey && !event.altKey &&
    !event.ctrlKey && !event.metaKey && !event.isComposing && event.keyCode !== 229;
}
