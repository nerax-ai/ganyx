import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlatform, type Platform } from "./platform";
import { createApp } from "./app";
import type { ExecutionRequest, RunExecutor } from "./execution";

const secret = "synthetic-webhook-signing-secret-123456";
const signed = (
  event: unknown,
  timestamp = String(Math.floor(Date.now() / 1000)),
  key = secret,
) => {
  const body = JSON.stringify(event);
  return {
    body,
    headers: new Headers({
      "content-type": "application/json",
      "x-ganyx-timestamp": timestamp,
      "x-ganyx-signature": `sha256=${createHmac("sha256", key).update(`${timestamp}.${body}`).digest("hex")}`,
    }),
  };
};
async function setup(path = ":memory:", executor?: RunExecutor) {
  const calls: ExecutionRequest[] = [];
  const p = createPlatform({
    databasePath: path,
    masterKey: new Uint8Array(32).fill(7),
    publicOrigin: "https://ganyx.example",
    executor: executor ?? {
      async execute(request) {
        calls.push(request);
        return {
          text: `answer:${request.input}`,
          messages: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    },
  });
  const alice = await p.identity.createUser(
    "channel-alice",
    "channel-password-123",
  );
  const bob = await p.identity.createUser(
    "channel-bob",
    "channel-password-123",
  );
  const add = (owner: string, model: string) => {
    const agent = p.agents.create(owner, {
      name: model,
      description: "",
      definition: {
        instructions: "be helpful",
        inputSchema: { type: "string" },
        resources: [],
        capabilities: [],
      },
    });
    p.agents.publish(owner, agent.id, "private");
    const connection = p.connections.create(owner, {
      name: model,
      protocol: "openai-chat",
      model,
      baseURL: "https://llm.example/v1",
      apiKey: `synthetic-${model}-key`,
      capabilities: [],
    });
    return p.instances.create(owner, {
      name: model,
      agentId: agent.id,
      connectionId: connection.id,
    });
  };
  const first = add(alice.id, "alice-model"),
    second = add(bob.id, "bob-model");
  const channel = p.channels.create(alice.id, {
    name: "company-chat",
    signingSecret: secret,
  });
  const receive = (event: unknown, timestamp?: string, key?: string) =>
    p.channels.receive(channel.id, signed(event, timestamp, key));
  const pair = async (
    owner: string,
    instanceId: string,
    actor: string,
    conversation = "group",
  ) => {
    const pending = p.channels.pair(owner, {
      channelId: channel.id,
      instanceId,
    });
    const receipt = await receive({
      id: `pair-${actor}-${conversation}`,
      type: "pair",
      actor,
      conversation,
      code: pending.code,
    });
    assert.equal(receipt.disposition, "paired");
    return { pending, receipt };
  };
  return { p, alice, bob, first, second, channel, calls, receive, pair };
}

test("signed channel events use each paired caller instance, deduplicate atomically and never borrow the channel owner model", async () => {
  const s = await setup();
  try {
    assert.ok(!JSON.stringify(s.channel).includes(secret));
    await s.pair(s.alice.id, s.first.id, "alice-chat");
    await s.pair(s.bob.id, s.second.id, "bob-chat");
    const event = {
      id: "message-1",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "hello",
    };
    const receipts = await Promise.all(
      Array.from({ length: 8 }, () => s.receive(event)),
    );
    assert.ok(
      receipts.every((receipt) => receipt.runId === receipts[0]!.runId),
    );
    const bobRun = await s.p.runs.wait(s.bob.id, receipts[0]!.runId!);
    assert.equal(bobRun.status, "succeeded");
    assert.equal(bobRun.model, "bob-model");
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0]!.connection.apiKey, "synthetic-bob-model-key");
    assert.throws(() => s.p.runs.get(s.alice.id, bobRun.id), {
      code: "not_found",
    });
    const alice = await s.receive({
      ...event,
      id: "message-2",
      actor: "alice-chat",
    });
    assert.notEqual(alice.sessionId, bobRun.sessionId);
    assert.equal(
      (await s.p.runs.wait(s.alice.id, alice.runId!)).model,
      "alice-model",
    );
    await assert.rejects(s.receive({ ...event, input: "changed" }), {
      code: "webhook_event_conflict",
    });
    await assert.rejects(s.receive(event, undefined, "wrong-key"), {
      code: "invalid_webhook_signature",
    });
    await assert.rejects(s.receive(event, "1"), {
      code: "invalid_webhook_signature",
    });
    await assert.rejects(
      s.receive({ ...event, id: "unpaired", actor: "stranger" }),
      { code: "channel_not_paired" },
    );
    assert.equal(s.p.channels.bindings(s.alice.id).items.length, 1);
    assert.equal(s.p.channels.bindings(s.bob.id).items.length, 1);
    const persisted =
      JSON.stringify(s.p.db.prepare("SELECT * FROM channels").all()) +
      JSON.stringify(s.p.db.prepare("SELECT * FROM channel_bindings").all());
    assert.ok(!persisted.includes(secret));
    assert.ok(!persisted.includes("gax_"));
  } finally {
    await s.p.close();
  }
});

test("pairing codes are one-use, owner-bound and revocable; group conversations never share Session history", async () => {
  const s = await setup();
  try {
    assert.throws(
      () =>
        s.p.channels.pair(s.bob.id, {
          channelId: s.channel.id,
          instanceId: s.first.id,
        }),
      { code: "not_found" },
    );
    const { pending } = await s.pair(s.bob.id, s.second.id, "bob-chat");
    assert.ok(
      !JSON.stringify(
        s.p.db.prepare("SELECT * FROM channel_pairings").all(),
      ).includes(pending.code),
    );
    await assert.rejects(
      s.receive({
        id: "reuse-code",
        type: "pair",
        actor: "intruder",
        conversation: "group",
        code: pending.code,
      }),
      { code: "invalid_pairing_code" },
    );
    const expired = s.p.channels.pair(s.alice.id, {
      channelId: s.channel.id,
      instanceId: s.first.id,
    });
    s.p.db.prepare("UPDATE channel_pairings SET expires_at = 0").run();
    await assert.rejects(
      s.receive({
        id: "expired",
        type: "pair",
        actor: "new",
        conversation: "group",
        code: expired.code,
      }),
      { code: "invalid_pairing_code" },
    );
    const first = await s.receive({
      id: "turn-1",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "first",
    });
    await s.p.runs.wait(s.bob.id, first.runId!);
    const next = await s.receive({
      id: "turn-2",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "next",
    });
    assert.equal(next.sessionId, first.sessionId);
    await s.p.runs.wait(s.bob.id, next.runId!);
    await s.pair(s.bob.id, s.second.id, "bob-chat", "another-room");
    const other = await s.receive({
      id: "turn-3",
      type: "message",
      actor: "bob-chat",
      conversation: "another-room",
      input: "separate",
    });
    assert.notEqual(other.sessionId, first.sessionId);
    const binding = s.p.channels
      .bindings(s.bob.id)
      .items.find((item) => item.conversation === "group")!;
    assert.throws(() => s.p.channels.revoke(s.alice.id, binding.id), {
      code: "not_found",
    });
    s.p.channels.revoke(s.bob.id, binding.id);
    await assert.rejects(
      s.receive({
        id: "revoked",
        type: "message",
        actor: "bob-chat",
        conversation: "group",
        input: "must not run",
      }),
      { code: "channel_not_paired" },
    );
    assert.ok(
      !s.p.tokens
        .page(s.bob.id)
        .items.some(
          (token) => !token.revoked && token.name === `channel-${binding.id}`,
        ),
    );
  } finally {
    await s.p.close();
  }
});

test("channel disable cancels only channel-authorized active Runs and never grants a webhook management access", async () => {
  const executor: RunExecutor = {
    execute: (request) =>
      new Promise((_resolve, reject) => {
        if (request.signal.aborted) reject(request.signal.reason);
        else
          request.signal.addEventListener(
            "abort",
            () => reject(request.signal.reason),
            { once: true },
          );
      }),
  };
  const s = await setup(":memory:", executor);
  try {
    await s.pair(s.bob.id, s.second.id, "bob-chat");
    const receipt = await s.receive({
      id: "active",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "wait",
    });
    const independent = s.p.runs.create(s.alice.id, {
      instanceId: s.first.id,
      input: "independent",
    });
    s.p.channels.update(s.alice.id, s.channel.id, { enabled: false });
    assert.equal(
      (await s.p.runs.wait(s.bob.id, receipt.runId!)).status,
      "cancelled",
    );
    assert.ok(
      ["running", "queued"].includes(
        s.p.runs.get(s.alice.id, independent.id).status,
      ),
    );
    await assert.rejects(
      s.receive({
        id: "disabled",
        type: "message",
        actor: "bob-chat",
        conversation: "group",
        input: "never",
      }),
      { code: "channel_disabled" },
    );
    const app = createApp(s.p);
    const hook = signed({
      id: "bad",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "never",
    });
    assert.equal(
      (
        await app.request("/v1/channels", {
          method: "POST",
          headers: hook.headers,
          body: hook.body,
        })
      ).status,
      401,
    );
    await s.p.runs.cancel(s.alice.id, independent.id);
  } finally {
    await s.p.close();
  }
});

test("channel bindings and deduplication survive restart without storing bearer tokens or pairing codes in cleartext", async () => {
  const root = await mkdtemp(join(tmpdir(), "ganyx-channels-"));
  let p: Platform | undefined;
  try {
    const s = await setup(join(root, "platform.sqlite"));
    p = s.p;
    await s.pair(s.bob.id, s.second.id, "bob-chat");
    const event = {
      id: "persistent",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "hello",
    };
    const receipt = await s.receive(event);
    await p.runs.wait(s.bob.id, receipt.runId!);
    p.db
      .prepare(
        "UPDATE channel_deliveries SET receipt = NULL WHERE channel_id = ? AND event_id = ?",
      )
      .run(s.channel.id, event.id);
    await p.close();
    p = undefined;
    let executions = 0;
    p = createPlatform({
      databasePath: join(root, "platform.sqlite"),
      masterKey: new Uint8Array(32).fill(7),
      publicOrigin: "https://ganyx.example",
      executor: {
        async execute() {
          executions++;
          return { text: "new", messages: [] };
        },
      },
    });
    assert.equal(
      (await p.channels.receive(s.channel.id, signed(event))).runId,
      receipt.runId,
    );
    assert.equal(executions, 0);
    const next = await p.channels.receive(
      s.channel.id,
      signed({ ...event, id: "next" }),
    );
    assert.equal(next.sessionId, receipt.sessionId);
    assert.equal(
      (await p.runs.wait(s.bob.id, next.runId!)).status,
      "succeeded",
    );
  } finally {
    await p?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent reuse of an event ID with different signed bytes never shares the first admission", async () => {
  const s = await setup();
  try {
    await s.pair(s.bob.id, s.second.id, "bob-chat");
    const event = {
      id: "racing-content",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "first",
    };
    const first = s.receive(event);
    await assert.rejects(s.receive({ ...event, input: "different" }), {
      code: "webhook_event_conflict",
    });
    await s.p.runs.wait(s.bob.id, (await first).runId!);
    assert.equal(s.calls.length, 1);
  } finally {
    await s.p.close();
  }
});

test("one chat identity has only one concurrent admission, while other conversations remain independent", async () => {
  const s = await setup();
  try {
    await s.pair(s.bob.id, s.second.id, "bob-chat");
    await s.pair(s.bob.id, s.second.id, "bob-chat", "another-room");
    const event = {
      id: "first-admission",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "first",
    };
    const first = s.receive(event);
    await assert.rejects(s.receive({ ...event, id: "second-admission" }), {
      code: "channel_busy",
    });
    const other = await s.receive({
      ...event,
      id: "other-room",
      conversation: "another-room",
    });
    const receipt = await first;
    assert.notEqual(other.sessionId, receipt.sessionId);
    await Promise.all([
      s.p.runs.wait(s.bob.id, receipt.runId!),
      s.p.runs.wait(s.bob.id, other.runId!),
    ]);
    const next = await s.receive({ ...event, id: "second-admission" });
    assert.equal(next.sessionId, receipt.sessionId);
    await s.p.runs.wait(s.bob.id, next.runId!);
    assert.equal(s.p.sessions.page(s.bob.id).items.length, 2);
  } finally {
    await s.p.close();
  }
});

test("reset cannot race an unsaved first admission and creates a new conversation only after acknowledgement", async () => {
  const s = await setup();
  try {
    await s.pair(s.bob.id, s.second.id, "bob-chat");
    const message = {
      id: "before-reset",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "first",
    };
    const first = s.receive(message);
    const reset = {
      id: "racing-reset",
      type: "reset",
      actor: "bob-chat",
      conversation: "group",
    };
    await assert.rejects(s.receive(reset), { code: "channel_busy" });
    const receipt = await first;
    await s.p.runs.wait(s.bob.id, receipt.runId!);
    assert.equal((await s.receive(reset)).disposition, "reset");
    const next = await s.receive({ ...message, id: "after-reset" });
    assert.notEqual(next.sessionId, receipt.sessionId);
    await s.p.runs.wait(s.bob.id, next.runId!);
  } finally {
    await s.p.close();
  }
});

test("disabling or rotating a channel before deferred admission prevents new bindings and Runs", async () => {
  const s = await setup();
  try {
    const code = s.p.channels.pair(s.bob.id, {
      channelId: s.channel.id,
      instanceId: s.second.id,
    }).code;
    const pair = s.receive({
      id: "disabled-pair",
      type: "pair",
      actor: "bob-chat",
      conversation: "group",
      code,
    });
    s.p.channels.update(s.alice.id, s.channel.id, { enabled: false });
    await assert.rejects(pair, { code: "channel_disabled" });
    assert.equal(s.p.channels.bindings(s.bob.id).items.length, 0);
    s.p.channels.update(s.alice.id, s.channel.id, { enabled: true });
    await s.receive({
      id: "actual-pair",
      type: "pair",
      actor: "bob-chat",
      conversation: "group",
      code,
    });
    const message = s.receive({
      id: "rotated-message",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "must not run",
    });
    s.p.channels.update(s.alice.id, s.channel.id, {
      signingSecret: `${secret}-rotated`,
    });
    await assert.rejects(message, { code: "channel_changed" });
    assert.equal(s.calls.length, 0);
  } finally {
    await s.p.close();
  }
});

test("binding management reflects the same application-token revocation and expiry as channel admission", async () => {
  const s = await setup();
  try {
    await s.pair(s.bob.id, s.second.id, "bob-chat");
    const binding = s.p.channels.bindings(s.bob.id).items[0]!;
    const token = s.p.db
      .prepare<[string], { id: string; expires_at: number }>(
        "SELECT t.id, t.expires_at FROM api_tokens t JOIN channel_bindings b ON b.token_id = t.id WHERE b.id = ?",
      )
      .get(binding.id)!;
    assert.equal("expiresAt" in binding && binding.expiresAt, token.expires_at);
    s.p.tokens.revoke(s.bob.id, token.id);
    assert.equal(s.p.channels.bindings(s.bob.id).items[0]!.revoked, true);
    await assert.rejects(
      s.receive({
        id: "revoked-token",
        type: "message",
        actor: "bob-chat",
        conversation: "group",
        input: "must not run",
      }),
      { code: "unauthenticated" },
    );
    assert.equal(s.calls.length, 0);
  } finally {
    await s.p.close();
  }
});

test("an unacknowledged delivery never repeats execution after its original Run history was deleted", async () => {
  const s = await setup();
  try {
    await s.pair(s.bob.id, s.second.id, "bob-chat");
    const event = {
      id: "uncertain-delivery",
      type: "message",
      actor: "bob-chat",
      conversation: "group",
      input: "hello",
    };
    const receipt = await s.receive(event);
    await s.p.runs.wait(s.bob.id, receipt.runId!);
    // Model a crash between Run creation and receipt persistence, then explicit user history deletion.
    s.p.db
      .prepare(
        "UPDATE channel_deliveries SET receipt = NULL WHERE channel_id = ? AND event_id = ?",
      )
      .run(s.channel.id, event.id);
    s.p.sessions.delete(s.bob.id, receipt.sessionId!);
    await assert.rejects(s.receive(event), {
      code: "webhook_event_interrupted",
    });
    assert.equal(s.calls.length, 1);
  } finally {
    await s.p.close();
  }
});
