import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { fetch } from "undici";
import { z } from "zod";
import type Database from "better-sqlite3";
import type { ChannelEvent } from "@ganyx/contracts";
import type { ChannelService } from "./channels";
import type { RunService } from "./runs";
import { assertTokenAgent } from "./auth";
import { ApiError } from "./errors";
import { pinTarget, type NetworkPolicy } from "./network";
import { createSecretRedactor } from "./redaction";

export interface SlackOptions {
  apiBaseURL?: string;
}
type ReplyRow = {
  channel_id: string;
  event_id: string;
  target_channel: string;
  target_thread: string | null;
  credential_hash: string;
};
const id = z.string().regex(/^[A-Z][A-Z0-9]{5,32}$/);
const timestamp = z.string().regex(/^\d{1,16}\.\d{1,10}$/);
export const slackEventEnvelopeSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("url_verification"),
      challenge: z.string().min(1).max(4096),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("event_callback"),
      team_id: id,
      event_id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
      event: z.object({ type: z.string().max(128) }).passthrough(),
    })
    .passthrough(),
]);
const messageSchema = z
  .object({
    type: z.enum(["message", "app_mention"]),
    channel: id,
    user: id,
    ts: timestamp,
    thread_ts: timestamp.optional(),
    text: z.string().min(1).max(32_000),
  })
  .passthrough();

function decode(body: Uint8Array, headers: Headers, key: string) {
  if (body.byteLength > 65_536)
    throw new ApiError("request_too_large", 413, "Slack request exceeds the size limit");
  const stamp = headers.get("x-slack-request-timestamp") ?? "",
    signature = headers.get("x-slack-signature") ?? "";
  if (
    !/^\d{1,12}$/.test(stamp) ||
    Math.abs(Date.now() / 1000 - Number(stamp)) > 300 ||
    !/^v0=[a-f0-9]{64}$/.test(signature)
  )
    throw new ApiError(
      "invalid_webhook_signature",
      401,
      "Slack signature is invalid or expired",
    );
  const expected = `v0=${createHmac("sha256", key).update(`v0:${stamp}:`).update(body).digest("hex")}`;
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature)))
    throw new ApiError(
      "invalid_webhook_signature",
      401,
      "Slack signature is invalid or expired",
    );
  try {
    return slackEventEnvelopeSchema.parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body),
      ),
    );
  } catch {
    throw new ApiError(
      "invalid_request",
      400,
      "Slack event must be valid UTF-8 JSON",
    );
  }
}

/** A transport outbox, not a Run queue: only observes the existing RunService and posts bounded final text. */
export class SlackService {
  readonly #receiving = new Set<Promise<unknown>>();
  readonly #replyReservations = new Set<string>();
  readonly #shutdown = new AbortController();
  readonly #timer: ReturnType<typeof setInterval>;
  #flushing: Promise<void> | undefined;
  #closed = false;
  constructor(
    readonly db: Database.Database,
    readonly channels: ChannelService,
    readonly runs: RunService,
    readonly network: NetworkPolicy = {},
    readonly options: SlackOptions = {},
  ) {
    // A crash after sending may already have reached Slack. Never pretend that replay is safe.
    db.prepare(
      "UPDATE channel_replies SET status = 'uncertain', error_code = 'reply_interrupted' WHERE status = 'sending'",
    ).run();
    this.#timer = setInterval(() => {
      void this.flush().catch(() =>
        console.error("Slack reply dispatch failed"),
      );
    }, 1000);
    this.#timer.unref();
  }
  receive(channelId: string, body: Uint8Array, headers: Headers) {
    if (this.#closed) throw new ApiError("shutting_down", 503, "Service is shutting down");
    if (this.#receiving.size >= 128)
      throw new ApiError("webhook_limit", 429, "Too many concurrent Slack requests");
    const done = this.#receive(channelId, body, headers).finally(() =>
      this.#receiving.delete(done),
    );
    this.#receiving.add(done);
    return done;
  }
  async #receive(channelId: string, body: Uint8Array, headers: Headers) {
    const context = this.channels.adapterContext(channelId, "slack");
    const payload = decode(body, headers, context.signingSecret);
    if (payload.type === "url_verification")
      return { challenge: payload.challenge };
    if (payload.team_id !== context.slack.teamId)
      throw new ApiError("slack_team_denied", 403, "Slack workspace does not match");
    const raw = payload.event;
    if (
      !["message", "app_mention"].includes(raw.type) ||
      raw.bot_id ||
      raw.subtype ||
      raw.user === context.slack.botUserId
    )
      return { ok: true as const };
    const parsed = messageSchema.safeParse(raw);
    if (!parsed.success)
      throw new ApiError(
        "invalid_request",
        400,
        "Slack message lacks a valid identity or content",
      );
    const message = parsed.data;
    // Read plain messages only in DMs; group channels require explicit mention of this installed bot.
    if (message.type === "message" && !message.channel.startsWith("D"))
      return { ok: true as const };
    const mention = `<@${context.slack.botUserId}>`;
    if (
      message.type === "app_mention" &&
      !message.text.trimStart().startsWith(mention)
    )
      return { ok: true as const };
    const text = (
      message.type === "app_mention"
        ? message.text.trimStart().slice(mention.length)
        : message.text
    ).trim();
    if (!text) return { ok: true as const };
    const thread =
      message.thread_ts ??
      (message.type === "app_mention" ? message.ts : undefined);
    const identity = {
      id: payload.event_id,
      actor: message.user,
      conversation: `${message.channel}:${thread ?? "root"}`,
    };
    let event: ChannelEvent;
    if (/^pair(?:\s|$)/.test(text)) {
      const code = /^pair\s+(gp_[A-Za-z0-9_-]{43})$/.exec(text)?.[1];
      if (!code)
        throw new ApiError(
          "invalid_request",
          400,
          "Send pair and the one-time pairing code",
        );
      event = { ...identity, type: "pair", code };
    } else if (text === "new") event = { ...identity, type: "reset" };
    else if (/^json(?:\s|$)/.test(text)) {
      let input: unknown;
      try {
        input = JSON.parse(text.slice(4).trim());
      } catch {
        throw new ApiError(
          "invalid_request",
          400,
          "The input after json must be valid JSON",
        );
      }
      event = { ...identity, type: "message", input };
    } else event = { ...identity, type: "message", input: { prompt: text } };
    const existing = this.db
      .prepare(
        "SELECT 1 FROM channel_replies WHERE channel_id = ? AND event_id = ?",
      )
      .get(channelId, payload.event_id);
    const reservation = JSON.stringify([channelId, payload.event_id]);
    const reserve = !existing && !this.#replyReservations.has(reservation);
    if (reserve) {
      if (
        this.#replyReservations.size +
          this.db
            .prepare<[], { count: number }>(
              "SELECT count(*) AS count FROM channel_replies WHERE status IN ('pending', 'sending')",
            )
            .get()!.count >=
        256
      )
        throw new ApiError(
          "reply_limit",
          429,
          "Pending reply limit reached; try again later",
        );
      this.#replyReservations.add(reservation);
    }
    try {
      await this.channels.receiveVerifiedAdapter(
        channelId,
        event,
        createHash("sha256").update(body).digest("hex"),
        context.generation,
      );
      this.db
        .prepare(
          "INSERT INTO channel_replies (channel_id, event_id, target_channel, target_thread, credential_hash, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        )
        .run(
          channelId,
          payload.event_id,
          message.channel,
          thread ?? null,
          context.generation,
          Date.now(),
        );
      return { ok: true as const };
    } finally {
      if (reserve) this.#replyReservations.delete(reservation);
    }
  }

  flush(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (!this.#flushing)
      this.#flushing = this.#flush().finally(() => {
        this.#flushing = undefined;
      });
    return this.#flushing;
  }
  #status(row: ReplyRow, state: string, code: string | null = null) {
    this.db
      .prepare(
        "UPDATE channel_replies SET status = ?, error_code = ? WHERE channel_id = ? AND event_id = ?",
      )
      .run(state, code, row.channel_id, row.event_id);
  }
  #reply(row: ReplyRow) {
    const context = this.channels.replyContext(
      row.channel_id,
      row.event_id,
      row.credential_hash,
    );
    let text: string;
    if (context.receipt.disposition === "paired")
      text =
        "Your personal agent instance is paired. Send a task to start, or send new to start a session. Replies are sent to this chat and are visible to group members.";
    else if (context.receipt.disposition === "reset")
      text = "A new session was created; the next message will not use previous session history.";
    else {
      const run = this.runs.get(context.ownerId, context.receipt.runId!);
      assertTokenAgent(context.auth, run.agentId);
      if (!context.auth.grant?.scopes.includes("runs:read"))
        throw new ApiError("token_scope_denied", 403, "Chat identity does not have read permission");
      if (["queued", "running"].includes(run.status)) return;
      text =
        run.status === "succeeded"
          ? run.text || "Task completed. View the full result in the platform run history."
          : `Task did not complete (${run.status} / ${run.error?.code ?? "execution_failed"}); view it on the platform or send new to start again.`;
    }
    text = createSecretRedactor([
      context.slack.botToken,
      context.signingSecret,
    ])(text);
    const chars = Array.from(text);
    return {
      context,
      text:
        chars.length > 3500
          ? chars.slice(0, 3400).join("") +
            "\n[Reply truncated; view the full result on the platform]"
          : text,
    };
  }
  async #flush() {
    const rows = this.db
      .prepare<[], ReplyRow>(
        "SELECT * FROM channel_replies WHERE status = 'pending' ORDER BY created_at, event_id LIMIT 256",
      )
      .all();
    const ready: ReplyRow[] = [];
    for (const row of rows) {
      try {
        const reply = this.#reply(row);
        if (reply) ready.push(row);
      } catch {
        this.#status(row, "skipped", "reply_authorization_lost");
      }
      if (ready.length >= 8) break;
    }
    const results = await Promise.allSettled(ready.map((row) => this.#send(row)));
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(failures, "slack_reply_cleanup_failed");
  }
  async #send(row: ReplyRow) {
    let target: Awaited<ReturnType<typeof pinTarget>> | undefined,
      sending = false;
    try {
      const signal = AbortSignal.any([
        AbortSignal.timeout(5000),
        this.#shutdown.signal,
      ]);
      target = await pinTarget(
        this.options.apiBaseURL ?? "https://slack.com/api/",
        this.network,
        undefined,
        signal,
      );
      const reply = this.#reply(row); // Recheck after DNS and immediately before the only external write.
      if (!reply) return;
      signal.throwIfAborted();
      this.#status(row, "sending");
      sending = true;
      const response = await fetch(target.url("chat.postMessage"), {
        method: "POST",
        redirect: "error",
        dispatcher: target.dispatcher,
        signal,
        headers: {
          authorization: `Bearer ${reply.context.slack.botToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          channel: row.target_channel,
          ...(row.target_thread ? { thread_ts: row.target_thread } : {}),
          text: reply.text,
          mrkdwn: false,
          parse: "none",
          link_names: false,
          unfurl_links: false,
          unfurl_media: false,
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        this.#status(
          row,
          response.status === 429 ? "failed" : "uncertain",
          `slack_http_${response.status}`,
        );
        return;
      }
      if (!response.body) throw new Error("empty_slack_response");
      const reader = response.body.getReader();
      let size = 0,
        body = "";
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 65_536) throw new Error("oversized_slack_response");
          body += decoder.decode(part.value, { stream: true });
        }
        body += decoder.decode();
      } finally {
        await reader.cancel().catch(() => {});
      }
      const parsed = z
        .object({ ok: z.boolean(), ts: timestamp.optional() })
        .safeParse(JSON.parse(body));
      if (!parsed.success || (parsed.data.ok && !parsed.data.ts))
        throw new Error("invalid_slack_response");
      this.#status(
        row,
        parsed.data.ok ? "sent" : "failed",
        parsed.data.ok ? null : "slack_api_rejected",
      );
    } catch {
      this.#status(
        row,
        sending ? "uncertain" : "skipped",
        sending ? "reply_result_unknown" : "reply_unavailable",
      );
    } finally {
      await target?.close();
    }
  }
  async close() {
    this.#closed = true;
    clearInterval(this.#timer);
    await Promise.allSettled([...this.#receiving]);
    this.#shutdown.abort();
    await this.#flushing;
  }
}
