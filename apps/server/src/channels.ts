import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type Database from "better-sqlite3";
import {
  channelBindingSchema,
  channelEventSchema,
  channelReceiptSchema,
  channelSchema,
  createChannelPairingSchema,
  createChannelSchema,
  createRunSchema,
  updateChannelSchema,
  slackConfigurationSchema,
  giteaConfigurationSchema,
  type ChannelEvent,
  type ChannelReceipt,
} from "@ganyx/contracts";
import type { z } from "zod";
import type { SecretBox } from "./secrets";
import type { AuthService } from "./auth";
import type { TokenService } from "./tokens";
import type { InstanceService } from "./instances";
import type { InvocationService } from "./invocation";
import type { RunService } from "./runs";
import { ApiError, notFound } from "./errors";
import { pageWindow, pageResult, type PageQuery } from "./pagination";
import { endpointURL, type NetworkPolicy } from "./network";

type ChannelRow = {
  id: string;
  owner_id: string;
  name: string;
  secret_envelope: string;
  adapter: "generic" | "slack" | "gitea";
  slack_envelope: string | null;
  gitea_configuration: string | null;
  enabled: number;
  created_at: number;
};
type BindingRow = {
  id: string;
  channel_id: string;
  owner_id: string;
  instance_id: string;
  actor: string;
  conversation: string;
  token_id: string;
  token_envelope: string;
  session_id: string | null;
  revoked: number;
  created_at: number;
};
type DeliveryRow = {
  content_hash: string;
  binding_id: string | null;
  session_id: string | null;
  receipt: string | null;
  error_code: string | null;
};
const digest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

/** Transport identity and a durable inbox only. Every message enters the existing scoped InvocationService. */
export class ChannelService {
  readonly #pending = new Map<
    string,
    { hash: string; done: Promise<ChannelReceipt> }
  >();
  readonly #admitting = new Set<string>();
  #closed = false;
  constructor(
    readonly db: Database.Database,
    readonly secrets: SecretBox,
    readonly auth: AuthService,
    readonly tokens: TokenService,
    readonly instances: InstanceService,
    readonly invocations: InvocationService,
    readonly runs: RunService,
    readonly network: NetworkPolicy = {},
  ) {}

  #channel(id: string) {
    const row = this.db
      .prepare<[string], ChannelRow>("SELECT * FROM channels WHERE id = ?")
      .get(id);
    if (!row) throw notFound();
    return row;
  }
  #own(owner: string, id: string) {
    const row = this.#channel(id);
    if (row.owner_id !== owner) throw notFound();
    return row;
  }
  #dto(row: ChannelRow) {
    const slack = this.#slack(row);
    return channelSchema.parse({
      id: row.id,
      ownerId: row.owner_id,
      name: row.name,
      adapter: row.adapter,
      ...(slack
        ? { slack: { teamId: slack.teamId, botUserId: slack.botUserId } }
        : {}),
      ...(row.gitea_configuration ? { gitea: this.#gitea(row) } : {}),
      enabled: !!row.enabled,
      createdAt: row.created_at,
    });
  }
  #bindingDto(row: BindingRow) {
    const delivery = this.db
      .prepare<
        [string],
        { status: string; error_code: string | null; created_at: number }
      >(
        "SELECT r.status, r.error_code, r.created_at FROM channel_replies r JOIN channel_deliveries d USING(channel_id, event_id) WHERE d.binding_id = ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1",
      )
      .get(row.id);
    const token = this.db
      .prepare<[string], { revoked: number; expires_at: number }>(
        "SELECT revoked, expires_at FROM api_tokens WHERE id = ?",
      )
      .get(row.token_id)!;
    return channelBindingSchema.parse({
      id: row.id,
      channelId: row.channel_id,
      instanceId: row.instance_id,
      actor: row.actor,
      conversation: row.conversation,
      ...(row.session_id ? { sessionId: row.session_id } : {}),
      revoked: !!(row.revoked || token.revoked),
      createdAt: row.created_at,
      expiresAt: token.expires_at,
      ...(delivery
        ? {
            delivery: {
              status: delivery.status,
              createdAt: delivery.created_at,
              ...(delivery.error_code
                ? { errorCode: delivery.error_code }
                : {}),
            },
          }
        : {}),
    });
  }
  create(owner: string, raw: z.input<typeof createChannelSchema>) {
    const input = createChannelSchema.parse(raw);
    if (input.gitea && endpointURL(input.gitea.origin, this.network).origin !== input.gitea.origin)
      throw new ApiError("invalid_origin", 422, "Gitea must be bound to an exact origin");
    if (
      this.db
        .prepare<[string], { count: number }>(
          "SELECT count(*) AS count FROM channels WHERE owner_id = ?",
        )
        .get(owner)!.count >= 20
    )
      throw new ApiError("channel_limit", 409, "Channel limit reached");
    if (
      this.db
        .prepare("SELECT id FROM channels WHERE owner_id = ? AND name = ?")
        .get(owner, input.name)
    )
      throw new ApiError("channel_name_taken", 409, "Channel name already exists");
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO channels (id, owner_id, name, secret_envelope, adapter, slack_envelope, gitea_configuration, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        owner,
        input.name,
        this.secrets.seal(input.signingSecret, {
          ownerId: owner,
          connectionId: `channel:${id}`,
        }),
        input.adapter,
        input.slack
          ? this.secrets.seal(JSON.stringify(input.slack), {
              ownerId: owner,
              connectionId: `channel-slack:${id}`,
            })
          : null,
        input.gitea ? JSON.stringify(input.gitea) : null,
        Date.now(),
      );
    return this.#dto(this.#channel(id));
  }
  get(owner: string, id: string) {
    return this.#dto(this.#own(owner, id));
  }
  page(owner: string, query: PageQuery = {}) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db
      .prepare<[string, number, number, string, number], ChannelRow>(
        "SELECT * FROM channels WHERE owner_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?",
      )
      .all(owner, time, time, id, limit + 1);
    return pageResult(
      rows.map((row) => this.#dto(row)),
      limit,
      (item) => [item.createdAt, item.id],
    );
  }
  update(owner: string, id: string, raw: z.input<typeof updateChannelSchema>) {
    const input = updateChannelSchema.parse(raw),
      row = this.#own(owner, id);
    if (input.slackBotToken && row.adapter !== "slack")
      throw new ApiError(
        "invalid_request",
        400,
        "Only Slack channels can set a bot token",
      );
    if (
      input.name &&
      this.db
        .prepare(
          "SELECT id FROM channels WHERE owner_id = ? AND name = ? AND id != ?",
        )
        .get(owner, input.name, id)
    )
      throw new ApiError("channel_name_taken", 409, "Channel name already exists");
    this.db
      .prepare(
        "UPDATE channels SET name = ?, secret_envelope = ?, enabled = ?, slack_envelope = ? WHERE id = ?",
      )
      .run(
        input.name ?? row.name,
        input.signingSecret
          ? this.secrets.seal(input.signingSecret, {
              ownerId: owner,
              connectionId: `channel:${id}`,
            })
          : row.secret_envelope,
        input.enabled === undefined ? row.enabled : Number(input.enabled),
        input.slackBotToken
          ? this.secrets.seal(
              JSON.stringify({
                ...this.#slack(row),
                botToken: input.slackBotToken,
              }),
              {
                ownerId: owner,
                connectionId: `channel-slack:${id}`,
              },
            )
          : row.slack_envelope,
        id,
      );
    if (
      input.enabled === false ||
      input.signingSecret !== undefined ||
      input.slackBotToken !== undefined
    )
      for (const binding of this.db
        .prepare<[string], BindingRow>(
          "SELECT * FROM channel_bindings WHERE channel_id = ? AND revoked = 0",
        )
        .all(id)) {
        this.runs.invalidateToken(binding.owner_id, binding.token_id);
      }
    return this.get(owner, id);
  }
  pair(owner: string, raw: z.input<typeof createChannelPairingSchema>) {
    const input = createChannelPairingSchema.parse(raw),
      channel = this.#channel(input.channelId);
    if (!channel.enabled)
      throw new ApiError("channel_disabled", 409, "Channel is disabled");
    this.instances.resolve(owner, input.instanceId);
    this.db
      .prepare("DELETE FROM channel_pairings WHERE expires_at <= ?")
      .run(Date.now());
    if (
      this.db
        .prepare<[string], { count: number }>(
          "SELECT count(*) AS count FROM channel_pairings WHERE owner_id = ?",
        )
        .get(owner)!.count >= 5
    )
      throw new ApiError(
        "pairing_limit",
        429,
        "Too many unused pairing codes; wait for them to expire",
      );
    const code = `gp_${randomBytes(32).toString("base64url")}`,
      expiresAt = Date.now() + 600_000;
    this.db
      .prepare("INSERT INTO channel_pairings VALUES (?, ?, ?, ?, ?)")
      .run(digest(code), channel.id, owner, input.instanceId, expiresAt);
    return { code, expiresAt };
  }
  bindings(owner: string, query: PageQuery = {}) {
    const { limit, time, id } = pageWindow(query);
    const rows = this.db
      .prepare<[string, number, number, string, number], BindingRow>(
        "SELECT * FROM channel_bindings WHERE owner_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?",
      )
      .all(owner, time, time, id, limit + 1);
    return pageResult(
      rows.map((row) => this.#bindingDto(row)),
      limit,
      (item) => [item.createdAt, item.id],
    );
  }
  #revoke(row: BindingRow) {
    this.tokens.revoke(row.owner_id, row.token_id);
    this.db
      .prepare("UPDATE channel_bindings SET revoked = 1 WHERE id = ?")
      .run(row.id);
  }
  revoke(owner: string, id: string) {
    const row = this.db
      .prepare<[string, string], BindingRow>(
        "SELECT * FROM channel_bindings WHERE owner_id = ? AND id = ?",
      )
      .get(owner, id);
    if (!row) throw notFound();
    this.#revoke(row);
  }
  #activeBinding(channel: string, event: ChannelEvent) {
    return this.db
      .prepare<[string, string, string], BindingRow>(
        "SELECT * FROM channel_bindings WHERE channel_id = ? AND actor = ? AND conversation = ? AND revoked = 0",
      )
      .get(channel, event.actor, event.conversation);
  }
  #auth(row: BindingRow) {
    if (row.revoked || !this.#channel(row.channel_id).enabled)
      throw new ApiError(
        "channel_not_paired",
        403,
        "Chat identity is not paired or its authorization was revoked",
      );
    const token = this.secrets.open(row.token_envelope, {
      ownerId: row.owner_id,
      connectionId: `channel-binding:${row.id}`,
    });
    const auth = this.auth.resolve(token, "bearer");
    if (auth.user.id !== row.owner_id || auth.grant?.id !== row.token_id)
      throw new ApiError("channel_not_paired", 403, "Chat identity authorization is invalid");
    return auth;
  }
  #slack(row: ChannelRow) {
    return row.slack_envelope
      ? slackConfigurationSchema.parse(
          JSON.parse(
            this.secrets.open(row.slack_envelope, {
              ownerId: row.owner_id,
              connectionId: `channel-slack:${row.id}`,
            }),
          ),
        )
      : undefined;
  }
  #generation(row: ChannelRow) {
    return digest(`${row.secret_envelope}.${row.slack_envelope ?? ""}.${row.gitea_configuration ?? ""}`);
  }
  #gitea(row: ChannelRow) {
    return row.gitea_configuration ? giteaConfigurationSchema.parse(JSON.parse(row.gitea_configuration)) : undefined;
  }
  /** Server-internal adapter access; never exposed as an HTTP response or a user tool. */
  adapterContext(id: string, adapter: "slack" | "gitea") {
    const row = this.#channel(id);
    if (row.adapter !== adapter)
      throw new ApiError(
        "channel_adapter_mismatch",
        409,
        "This endpoint does not match the channel type",
      );
    if (!row.enabled) throw new ApiError("channel_disabled", 409, "Channel is disabled");
    return {
      generation: this.#generation(row),
      signingSecret: this.secrets.open(row.secret_envelope, {
        ownerId: row.owner_id,
        connectionId: `channel:${id}`,
      }),
      slack: this.#slack(row)!,
      gitea: this.#gitea(row)!,
    };
  }
  receiveVerifiedAdapter(
    id: string,
    event: ChannelEvent,
    hash: string,
    generation: string,
  ) {
    const row = this.#channel(id);
    if (row.adapter === "generic" || this.#generation(row) !== generation)
      throw new ApiError("channel_changed", 409, "Channel configuration changed");
    return this.#admit(row, channelEventSchema.parse(event), hash);
  }
  async bindVerifiedAdapter(owner: string, channelId: string, instanceId: string, actor: string, conversation: string, generation: string) {
    const pairing = this.pair(owner, { channelId, instanceId }), id = `adapter-bind:${randomUUID()}`;
    await this.receiveVerifiedAdapter(channelId, { id, type: 'pair', actor, conversation, code: pairing.code }, digest(id), generation);
    const row = this.#activeBinding(channelId, { id, type: 'reset', actor, conversation });
    if (!row || row.owner_id !== owner) throw notFound();
    return this.#bindingDto(row);
  }
  replyContext(channelId: string, eventId: string, generation: string) {
    const context = this.adapterContext(channelId, "slack");
    if (context.generation !== generation)
      throw new ApiError("channel_changed", 409, "Channel configuration changed");
    const delivery = this.db
      .prepare<[string, string], DeliveryRow>(
        "SELECT * FROM channel_deliveries WHERE channel_id = ? AND event_id = ?",
      )
      .get(channelId, eventId);
    const binding = delivery?.binding_id
      ? this.db
          .prepare<[string], BindingRow>(
            "SELECT * FROM channel_bindings WHERE id = ?",
          )
          .get(delivery.binding_id)
      : undefined;
    if (!binding || !delivery?.receipt) throw notFound();
    const auth = this.#auth(binding);
    this.instances.resolve(binding.owner_id, binding.instance_id);
    return {
      ...context,
      ownerId: binding.owner_id,
      auth,
      receipt: channelReceiptSchema.parse(JSON.parse(delivery.receipt)),
    };
  }
  #verify(
    row: ChannelRow,
    request: { body: string | Uint8Array; headers: Headers },
  ) {
    const size =
      typeof request.body === "string"
        ? Buffer.byteLength(request.body)
        : request.body.byteLength;
    if (size > 65_536)
      throw new ApiError("request_too_large", 413, "Webhook request exceeds the size limit");
    const timestamp = request.headers.get("x-ganyx-timestamp") ?? "",
      signature = request.headers.get("x-ganyx-signature") ?? "";
    if (
      !/^\d{1,12}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      !/^sha256=[a-f0-9]{64}$/.test(signature)
    )
      throw new ApiError(
        "invalid_webhook_signature",
        401,
        "Webhook signature is invalid or expired",
      );
    const key = this.secrets.open(row.secret_envelope, {
      ownerId: row.owner_id,
      connectionId: `channel:${row.id}`,
    });
    const expected = `sha256=${createHmac("sha256", key).update(`${timestamp}.`).update(request.body).digest("hex")}`;
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))
      throw new ApiError(
        "invalid_webhook_signature",
        401,
        "Webhook signature is invalid or expired",
      );
    if (!row.enabled) throw new ApiError("channel_disabled", 409, "Channel is disabled");
  }
  async receive(
    channelId: string,
    request: { body: string | Uint8Array; headers: Headers },
  ): Promise<ChannelReceipt> {
    if (this.#closed) throw new ApiError("shutting_down", 503, "The service is shutting down");
    const channel = this.#channel(channelId);
    if (channel.adapter !== "generic")
      throw new ApiError(
        "channel_adapter_mismatch",
        409,
        "This endpoint does not match the channel type",
      );
    this.#verify(channel, request);
    let value: unknown;
    try {
      const text =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
              request.body,
            );
      value = JSON.parse(text);
    } catch {
      throw new ApiError(
        "invalid_request",
        400,
        "Webhook must be valid UTF-8 JSON",
      );
    }
    const parsed = channelEventSchema.safeParse(value);
    if (!parsed.success)
      throw new ApiError("invalid_request", 400, "Webhook event does not match the API contract");
    return this.#admit(channel, parsed.data, digest(request.body));
  }
  #admit(
    channel: ChannelRow,
    event: ChannelEvent,
    hash: string,
  ): Promise<ChannelReceipt> {
    if (this.#closed) throw new ApiError("shutting_down", 503, "The service is shutting down");
    const channelId = channel.id,
      key = `${channelId}:${event.id}`;
    const existing = this.db
      .prepare<[string, string], DeliveryRow>(
        "SELECT * FROM channel_deliveries WHERE channel_id = ? AND event_id = ?",
      )
      .get(channelId, event.id);
    if (existing && existing.content_hash !== hash)
      throw new ApiError(
        "webhook_event_conflict",
        409,
        "An event ID cannot be reused with different content",
      );
    const pending = this.#pending.get(key);
    if (pending) {
      if (pending.hash !== hash)
        throw new ApiError(
          "webhook_event_conflict",
          409,
          "An event ID cannot be reused with different content",
        );
      return pending.done;
    }
    if (this.#pending.size >= 128)
      throw new ApiError("webhook_limit", 429, "Too many concurrent webhooks");
    // Reserve only admission, not execution. RunService remains the sole Session/concurrency authority.
    const identity = JSON.stringify([
      channelId,
      event.actor,
      event.conversation,
    ]);
    if (this.#admitting.has(identity))
      throw new ApiError(
        "channel_busy",
        409,
        "Another event is being admitted for this chat identity; retry later",
      );
    this.#admitting.add(identity);
    const done = Promise.resolve()
      .then(() => this.#receive(channel, event, hash))
      .finally(() => {
        this.#pending.delete(key);
        this.#admitting.delete(identity);
      });
    this.#pending.set(key, { hash, done });
    return done;
  }
  async #receive(
    channel: ChannelRow,
    event: ChannelEvent,
    hash: string,
  ): Promise<ChannelReceipt> {
    const channelId = channel.id,
      current = this.#channel(channelId);
    if (!current.enabled)
      throw new ApiError("channel_disabled", 409, "Channel is disabled");
    if (this.#generation(current) !== this.#generation(channel))
      throw new ApiError(
        "channel_changed",
        409,
        "Channel signing secret changed; sign again",
      );
    // No raw input or pairing code is duplicated into the inbox. RunService owns redaction and history.
    let delivery = this.db
      .prepare<[string, string], DeliveryRow>(
        "SELECT * FROM channel_deliveries WHERE channel_id = ? AND event_id = ?",
      )
      .get(channelId, event.id);
    if (delivery?.receipt && event.type === "pair")
      return channelReceiptSchema.parse(JSON.parse(delivery.receipt));
    if (event.type === "pair")
      return this.db
        .transaction(() => {
          const pending = this.db
            .prepare<
              [string, string, number],
              { owner_id: string; instance_id: string }
            >(
              "SELECT * FROM channel_pairings WHERE code_hash = ? AND channel_id = ? AND expires_at > ?",
            )
            .get(digest(event.code), channelId, Date.now());
          if (!pending)
            throw new ApiError(
              "invalid_pairing_code",
              403,
              "Pairing code is invalid, expired or already used",
            );
          const effective = this.instances.resolve(
              pending.owner_id,
              pending.instance_id,
            ),
            id = randomUUID();
          const token = this.tokens.create(pending.owner_id, {
            name: `channel-${id}`,
            agentIds: [effective.instance.agentId],
            scopes: ["runs:read", "runs:write"],
            expiresInDays: 30,
          });
          const previous = this.#activeBinding(channelId, event);
          if (previous) this.#revoke(previous);
          this.db
            .prepare(
              "INSERT INTO channel_bindings (id, channel_id, owner_id, instance_id, actor, conversation, token_id, token_envelope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              id,
              channelId,
              pending.owner_id,
              pending.instance_id,
              event.actor,
              event.conversation,
              token.item.id,
              this.secrets.seal(token.token, {
                ownerId: pending.owner_id,
                connectionId: `channel-binding:${id}`,
              }),
              Date.now(),
            );
          this.db
            .prepare("DELETE FROM channel_pairings WHERE code_hash = ?")
            .run(digest(event.code));
          const receipt: ChannelReceipt = { disposition: "paired" };
          this.db
            .prepare(
              "INSERT INTO channel_deliveries (channel_id, event_id, content_hash, binding_id, receipt, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .run(
              channelId,
              event.id,
              hash,
              id,
              JSON.stringify(receipt),
              Date.now(),
            );
          return receipt;
        })
        .immediate();
    const binding = delivery?.binding_id
      ? this.db
          .prepare<[string], BindingRow>(
            "SELECT * FROM channel_bindings WHERE id = ?",
          )
          .get(delivery.binding_id)
      : this.#activeBinding(channelId, event);
    if (!binding)
      throw new ApiError(
        "channel_not_paired",
        403,
        "Chat identity is not paired; use a personal pairing code first",
      );
    const auth = this.#auth(binding);
    if (delivery?.receipt)
      return channelReceiptSchema.parse(JSON.parse(delivery.receipt));
    if (delivery?.error_code)
      throw new ApiError(
        "webhook_event_rejected",
        409,
        "This event was rejected; retry with a new event ID",
      );
    if (event.type === "reset") {
      // Reset affects the next message, not an existing Run or another participant.
      const receipt: ChannelReceipt = { disposition: "reset" };
      this.db
        .transaction(() => {
          this.db
            .prepare(
              "UPDATE channel_bindings SET session_id = NULL WHERE id = ?",
            )
            .run(binding.id);
          this.db
            .prepare(
              "INSERT INTO channel_deliveries (channel_id, event_id, content_hash, binding_id, receipt, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .run(
              channelId,
              event.id,
              hash,
              binding.id,
              JSON.stringify(receipt),
              Date.now(),
            );
        })
        .immediate();
      return receipt;
    }
    const recovering = !!delivery;
    if (!delivery) {
      this.db
        .prepare(
          "INSERT INTO channel_deliveries (channel_id, event_id, content_hash, binding_id, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          channelId,
          event.id,
          hash,
          binding.id,
          channel.adapter === "gitea" ? null : binding.session_id,
          Date.now(),
        );
      delivery = {
        content_hash: hash,
        binding_id: binding.id,
        session_id: channel.adapter === "gitea" ? null : binding.session_id,
        receipt: null,
        error_code: null,
      };
    }
    try {
      const input = createRunSchema.parse({
        instanceId: binding.instance_id,
        input: event.input,
        ...(delivery.session_id ? { sessionId: delivery.session_id } : {}),
      });
      const key = `channel:${digest(`${channelId}:${event.id}`)}`;
      if (recovering) {
        let prior;
        try {
          prior = this.runs.findIdempotent(auth.user.id, input, key);
        } catch (error) {
          if (!(error instanceof ApiError && error.code === "idempotency_deleted")) throw error;
        }
        if (!prior) throw new ApiError(
          "webhook_event_interrupted",
          409,
          "The previous admission outcome is uncertain or its history was deleted; execution will not be repeated automatically",
        );
      }
      const run = await this.invocations.invoke(auth, input, key);
      this.#auth(binding);
      const receipt: ChannelReceipt = {
        disposition: "accepted",
        runId: run.id,
        sessionId: run.sessionId,
      };
      this.db
        .transaction(() => {
          this.db
            .prepare("UPDATE channel_bindings SET session_id = ? WHERE id = ?")
            .run(run.sessionId, binding.id);
          this.db
            .prepare(
              "UPDATE channel_deliveries SET receipt = ? WHERE channel_id = ? AND event_id = ?",
            )
            .run(JSON.stringify(receipt), channelId, event.id);
        })
        .immediate();
      return receipt;
    } catch (error) {
      this.db
        .prepare(
          "UPDATE channel_deliveries SET error_code = ? WHERE channel_id = ? AND event_id = ?",
        )
        .run(
          error instanceof ApiError ? error.code : "invocation_failed",
          channelId,
          event.id,
        );
      throw error;
    }
  }
  async close() {
    this.#closed = true;
    await Promise.allSettled(
      [...this.#pending.values()].map((value) => value.done),
    );
  }
}
