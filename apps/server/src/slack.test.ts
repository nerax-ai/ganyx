import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createPlatform } from "./platform";
import { createApp } from "./app";
import type { ExecutionRequest, RunExecutor } from "./execution";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { apiDocument } from "../api-document";
import { Agent } from "undici";

const secret = "slack-synthetic-signing-secret-12345";
const botToken = "xoxb-synthetic-bot-token-123456789";
function signed(
  body: string | Uint8Array,
  timestamp = String(Math.floor(Date.now() / 1000)),
) {
  return {
    "content-type": "application/json",
    "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:`).update(body).digest("hex")}`,
  };
}
async function setup(executor?: RunExecutor, databasePath = ":memory:") {
  const posts: { authorization?: string; body: Record<string, unknown> }[] = [];
  let responseMode:
    "ok" | "drop" | "rate-limit" | "api-error" | "redirect" | "oversize" = "ok";
  const outgoing = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    assert.equal(request.url, "/api/chat.postMessage");
    posts.push({
      authorization: request.headers.authorization,
      body: JSON.parse(body),
    });
    if (responseMode === "drop") {
      response.destroy();
      return;
    }
    if (responseMode === "rate-limit") {
      response.writeHead(429).end();
      return;
    }
    if (responseMode === "redirect") {
      response.writeHead(302, { location: "/stolen" }).end();
      return;
    }
    if (responseMode === "oversize") {
      response.writeHead(200).end("x".repeat(65_537));
      return;
    }
    if (responseMode === "api-error") {
      response
        .writeHead(200)
        .end(JSON.stringify({ ok: false, error: botToken }));
      return;
    }
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ ok: true, ts: "100.009" }));
  }).listen(0, "127.0.0.1");
  await once(outgoing, "listening");
  outgoing.unref();
  const origin = `http://127.0.0.1:${(outgoing.address() as AddressInfo).port}`;
  const calls: ExecutionRequest[] = [];
  const p = createPlatform({
    databasePath,
    masterKey: new Uint8Array(32).fill(9),
    publicOrigin: "https://ganyx.example",
    network: { allowedPrivateOrigins: [origin] },
    slack: { apiBaseURL: `${origin}/api/` },
    executor: executor ?? {
      async execute(request) {
        calls.push(request);
        return {
          text: `answer:${(request.input as { prompt: string }).prompt}`,
          messages: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    },
  });
  const alice = await p.identity.createUser(
      "slack-admin",
      "slack-password-123",
    ),
    bob = await p.identity.createUser("slack-user", "slack-password-123");
  const agent = p.agents.create(bob.id, {
    name: "slack-agent",
    description: "",
    definition: {
      instructions: "Answer",
      inputSchema: {
        type: "object",
        properties: { prompt: { type: "string" } },
        required: ["prompt"],
        additionalProperties: false,
      },
      capabilities: [],
      resources: [],
    },
  });
  p.agents.publish(bob.id, agent.id, "private");
  const connection = p.connections.create(bob.id, {
    name: "personal",
    model: "bob-model",
    protocol: "openai-chat",
    baseURL: "https://llm.example/v1",
    apiKey: "synthetic-bob-key",
    capabilities: [],
  });
  const instance = p.instances.create(bob.id, {
    name: "personal",
    agentId: agent.id,
    connectionId: connection.id,
  });
  const channel = p.channels.create(alice.id, {
    name: "slack-team",
    adapter: "slack",
    signingSecret: secret,
    slack: { teamId: "T123456", botUserId: "U999999", botToken },
  });
  const app = createApp(p),
    endpoint = `/webhooks/slack/${channel.id}`;
  const post = (payload: unknown, headers?: Record<string, string>) => {
    const body = JSON.stringify(payload);
    return app.request(endpoint, {
      method: "POST",
      headers: headers ?? signed(body),
      body,
    });
  };
  const event = (
    id: string,
    text: string,
    extra: Record<string, unknown> = {},
  ) => ({
    type: "event_callback",
    team_id: "T123456",
    event_id: id,
    event: {
      type: "message",
      channel: "D123456",
      user: "U123456",
      ts: "100.001",
      text,
      ...extra,
    },
  });
  const pair = async (id = "pair-1", extra: Record<string, unknown> = {}) => {
    const code = p.channels.pair(bob.id, {
      channelId: channel.id,
      instanceId: instance.id,
    }).code;
    const response = await post(
      event(
        id,
        `${extra.type === "app_mention" ? "<@U999999> " : ""}pair ${code}`,
        extra,
      ),
    );
    assert.equal(response.status, 200, await response.clone().text());
    await p.slack.flush();
    return code;
  };
  return {
    p,
    app,
    alice,
    bob,
    instance,
    channel,
    posts,
    calls,
    event,
    post,
    pair,
    endpoint,
    origin,
    setResponseMode(value: typeof responseMode) {
      responseMode = value;
    },
    async close() {
      if (p.db.open) await p.close();
      outgoing.closeAllConnections();
      await new Promise<void>((resolve) => outgoing.close(() => resolve()));
    },
  };
}

test("Slack verifies its actual v0 wire protocol before JSON and pins one team, ignoring bot and unsupported events", async () => {
  const s = await setup();
  try {
    assert.equal(
      (
        await s.app.request(s.endpoint, {
          method: "POST",
          body: "{",
          headers: signed("other"),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await s.app.request(s.endpoint, {
          method: "POST",
          body: "{",
          headers: signed("{"),
        })
      ).status,
      400,
    );
    const challenge = {
      type: "url_verification",
      challenge: "actual-slack-challenge",
    };
    const verified = await s.post(challenge);
    assert.equal(verified.status, 200);
    const result = await verified.json();
    assert.deepEqual(result, { challenge: challenge.challenge });
    const document = await apiDocument(),
      schemaId = "https://ganyx.example/slack-contract";
    const ajv = new Ajv2020({ strict: false });
    addFormats(ajv);
    ajv.addSchema({ ...document, $id: schemaId });
    const validate = ajv.compile({
      $ref: `${schemaId}#/paths/~1webhooks~1slack~1{id}/post/responses/200/content/application~1json/schema`,
    });
    assert.ok(validate(result), ajv.errorsText(validate.errors));
    assert.equal(
      (await s.post(challenge, signed(JSON.stringify(challenge), "1"))).status,
      401,
    );
    const body = JSON.stringify(s.event("wrong-team", "hello"));
    assert.equal(
      (await s.post({ ...JSON.parse(body), team_id: "T654321" })).status,
      403,
    );
    const canonical = JSON.stringify(s.event("invalid-utf8", "�")),
      bytes = Buffer.from(canonical),
      position = bytes.indexOf(Buffer.from("�")),
      invalid = Buffer.concat([
        bytes.subarray(0, position),
        Buffer.from([255]),
        bytes.subarray(position + 3),
      ]);
    assert.equal(
      (
        await s.app.request(s.endpoint, {
          method: "POST",
          headers: signed(canonical),
          body: invalid,
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await s.app.request(s.endpoint, {
          method: "POST",
          headers: signed(invalid),
          body: invalid,
        })
      ).status,
      400,
    );
    for (const extra of [
      { bot_id: "B123456" },
      { user: "U999999" },
      { subtype: "message_changed" },
      { type: "reaction_added" },
      { channel: "C123456" },
    ]) {
      assert.equal(
        (await s.post(s.event("ignored", "hello", extra))).status,
        200,
      );
    }
    await s.p.slack.flush();
    assert.equal(s.calls.length, 0);
    assert.equal(s.posts.length, 0);
    assert.equal(
      (
        await s.app.request(`/webhooks/channels/${s.channel.id}`, {
          method: "POST",
          headers: signed(body),
          body,
        })
      ).status,
      409,
    );
    assert.ok(!JSON.stringify(s.channel).includes(botToken));
    const stored = JSON.stringify(
      s.p.db.prepare("SELECT * FROM channels").all(),
    );
    assert.ok(!stored.includes(botToken) && !stored.includes(secret));
  } finally {
    await s.close();
  }
});

test("Slack pairs a caller, acknowledges without waiting for the Agent, and delivers only its safe result once", async () => {
  const s = await setup();
  try {
    const code = await s.pair();
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0]!.authorization, `Bearer ${botToken}`);
    assert.ok(!JSON.stringify(s.posts).includes(code));
    const payload = s.event("message-1", "hello");
    assert.equal((await s.post(payload)).status, 200);
    const runId = s.p.runs.page(s.bob.id).items[0]!.id;
    const run = await s.p.runs.wait(s.bob.id, runId);
    await s.p.slack.flush();
    assert.equal(run.model, "bob-model");
    assert.equal(s.calls.length, 1);
    assert.deepEqual(s.calls[0]!.input, { prompt: "hello" });
    assert.equal(s.calls[0]!.connection.apiKey, "synthetic-bob-key");
    assert.throws(() => s.p.runs.get(s.alice.id, runId), { code: "not_found" });
    assert.equal(s.posts.length, 2);
    assert.equal(s.posts[1]!.body.text, "answer:hello");
    assert.equal(s.posts[1]!.body.channel, "D123456");
    assert.equal(s.posts[1]!.body.mrkdwn, false);
    for (let i = 0; i < 3; i++)
      assert.equal((await s.post(payload)).status, 200);
    await s.p.slack.flush();
    assert.equal(s.posts.length, 2);
    assert.equal(s.calls.length, 1);
    assert.equal((await s.post(s.event("message-1", "changed"))).status, 409);
    assert.equal((await s.post(s.event("reset-1", "new"))).status, 200);
    await s.p.slack.flush();
    assert.equal((await s.post(s.event("message-2", "next"))).status, 200);
    const next = s.p.runs.page(s.bob.id).items[0]!;
    assert.notEqual(next.sessionId, run.sessionId);
    await s.p.runs.wait(s.bob.id, next.id);
    await s.p.slack.flush();
    assert.equal(
      s.p.channels.bindings(s.bob.id).items[0]!.delivery?.status,
      "sent",
    );
  } finally {
    await s.close();
  }
});

test("Slack group threads are isolated per actor and revoked bindings cannot send a pending result", async () => {
  let release!: () => void;
  const s = await setup({
    async execute() {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { text: "private-result", messages: [] };
    },
  });
  try {
    const thread = {
      type: "app_mention",
      channel: "C123456",
      thread_ts: "100.000",
    };
    await s.pair("pair-group", thread);
    assert.equal(s.posts[0]!.body.thread_ts, "100.000");
    const unpaired = await s.post(
      s.event("unpaired", "<@U999999> hello", { ...thread, user: "U222222" }),
    );
    assert.equal(unpaired.status, 403);
    const start = Date.now();
    assert.equal(
      (await s.post(s.event("slow", "<@U999999> hello", thread))).status,
      200,
    );
    assert.ok(
      Date.now() - start < 2000,
      "Slack admission must not wait for model completion",
    );
    const binding = s.p.channels.bindings(s.bob.id).items[0]!;
    s.p.channels.revoke(s.bob.id, binding.id);
    release();
    const run = s.p.runs.page(s.bob.id).items[0]!;
    await s.p.runs.wait(s.bob.id, run.id);
    await s.p.slack.flush();
    assert.equal(
      s.posts.length,
      1,
      "no result may escape after binding revocation",
    );
    assert.equal(
      s.p.channels.bindings(s.bob.id).items[0]!.delivery?.status,
      "skipped",
    );
  } finally {
    release?.();
    await s.close();
  }
});

test("Slack never retries ambiguous external writes or leaks API error bodies, and follows no redirects", async () => {
  for (const mode of [
    "drop",
    "rate-limit",
    "api-error",
    "redirect",
    "oversize",
  ] as const) {
    const s = await setup();
    try {
      await s.pair();
      s.setResponseMode(mode);
      const payload = s.event(`failure-${mode}`, "hello");
      assert.equal((await s.post(payload)).status, 200);
      const run = s.p.runs.page(s.bob.id).items[0]!;
      await s.p.runs.wait(s.bob.id, run.id);
      await s.p.slack.flush();
      const delivery = s.p.channels.bindings(s.bob.id).items[0]!.delivery!;
      assert.equal(
        delivery.status,
        ["api-error", "rate-limit"].includes(mode) ? "failed" : "uncertain",
      );
      assert.ok(!JSON.stringify(delivery).includes(botToken));
      s.setResponseMode("ok");
      assert.equal((await s.post(payload)).status, 200);
      await s.p.slack.flush();
      assert.equal(
        s.posts.length,
        2,
        `${mode}: retries may not duplicate the external reply`,
      );
      assert.equal(s.calls.length, 1);
    } finally {
      await s.close();
    }
  }
});

test("Slack rechecks channel rotation after network admission and before posting a result", async () => {
  const s = await setup();
  try {
    await s.pair();
    await s.post(s.event("rotate-before-send", "hello"));
    const run = s.p.runs.page(s.bob.id).items[0]!;
    await s.p.runs.wait(s.bob.id, run.id);
    const flushing = s.p.slack.flush();
    s.p.channels.update(s.alice.id, s.channel.id, {
      slackBotToken: "xoxb-rotated-synthetic-bot-token-12345",
    });
    await flushing;
    assert.equal(s.posts.length, 1);
    assert.equal(
      s.p.channels.bindings(s.bob.id).items[0]!.delivery!.status,
      "skipped",
    );
  } finally {
    await s.close();
  }
});

test("Slack preserves explicit JSON inputs without guessing an Agent schema or bypassing its validation", async () => {
  const s = await setup();
  try {
    await s.pair();
    assert.equal(
      (await s.post(s.event("json-malformed", "json {"))).status,
      400,
    );
    assert.equal(
      (await s.post(s.event("json-incompatible", 'json "wrong type"'))).status,
      422,
    );
    assert.equal(s.calls.length, 0);
    assert.equal(
      (await s.post(s.event("json-object", 'json {"prompt":"structured"}')))
        .status,
      200,
    );
    await s.p.runs.wait(s.bob.id, s.p.runs.page(s.bob.id).items[0]!.id);
    assert.deepEqual(s.calls[0]!.input, { prompt: "structured" });
    const agent = s.p.agents.create(s.bob.id, {
      name: "raw-input",
      description: "",
      definition: {
        instructions: "Answer",
        inputSchema: { type: "string" },
        capabilities: [],
        resources: [],
      },
    });
    s.p.agents.publish(s.bob.id, agent.id, "private");
    const instance = s.p.instances.create(s.bob.id, {
      name: "raw-input",
      agentId: agent.id,
      connectionId: s.instance.connectionId,
    });
    const code = s.p.channels.pair(s.bob.id, {
      channelId: s.channel.id,
      instanceId: instance.id,
    }).code;
    await s.post(s.event("raw-pair", `pair ${code}`, { user: "U333333" }));
    assert.equal(
      (
        await s.post(
          s.event("raw-string", 'json "literal input"', { user: "U333333" }),
        )
      ).status,
      200,
    );
    await s.p.runs.wait(s.bob.id, s.p.runs.page(s.bob.id).items[0]!.id);
    assert.equal(s.calls[1]!.input, "literal input");
  } finally {
    await s.close();
  }
});

test("Slack reserves the final outbox slot before concurrent admissions, without dropping an accepted reply", async () => {
  const s = await setup();
  try {
    await s.pair();
    const generation = s.p.channels.adapterContext(
      s.channel.id,
      "slack",
    ).generation;
    s.p.db
      .transaction(() => {
        for (let i = 0; i < 255; i++) {
          const id = `backlog-${i}`;
          s.p.db
            .prepare(
              "INSERT INTO channel_deliveries (channel_id, event_id, content_hash, created_at) VALUES (?, ?, ?, ?)",
            )
            .run(s.channel.id, id, "hash", Date.now());
          s.p.db
            .prepare(
              "INSERT INTO channel_replies (channel_id, event_id, target_channel, credential_hash, created_at) VALUES (?, ?, ?, ?, ?)",
            )
            .run(s.channel.id, id, "D123456", generation, Date.now());
        }
      })
      .immediate();
    const responses = await Promise.all([
      s.post(s.event("last-slot", "hello")),
      s.post(s.event("over-limit", "hello", { user: "U222222" })),
    ]);
    assert.deepEqual(
      responses.map((value) => value.status),
      [200, 429],
    );
    const count = s.p.db
      .prepare<[], { count: number }>(
        "SELECT count(*) AS count FROM channel_replies WHERE status IN ('pending', 'sending')",
      )
      .get()!.count;
    assert.equal(count, 256);
  } finally {
    await s.close();
  }
});

test("Slack resumes only pending replies after restart and preserves uncertain sending states without reexecuting a Run", async () => {
  const root = await mkdtemp(join(tmpdir(), "ganyx-slack-"));
  const path = join(root, "db.sqlite");
  const s = await setup(undefined, path);
  let reopened: ReturnType<typeof createPlatform> | undefined;
  const reopen = () =>
    createPlatform({
      databasePath: path,
      masterKey: new Uint8Array(32).fill(9),
      publicOrigin: "https://ganyx.example",
      network: { allowedPrivateOrigins: [s.origin] },
      slack: { apiBaseURL: `${s.origin}/api/` },
      executor: {
        async execute() {
          assert.fail("restart must never reexecute an existing Run");
        },
      },
    });
  try {
    await s.pair();
    await s.post(s.event("after-crash", "hello"));
    const run = s.p.runs.page(s.bob.id).items[0]!;
    await s.p.runs.wait(s.bob.id, run.id);
    await s.p.close();
    reopened = reopen();
    await reopened.slack.flush();
    assert.equal(
      s.posts.length,
      2,
      "a persisted pending reply is sent once after restart",
    );
    reopened.db
      .prepare(
        "UPDATE channel_replies SET status = 'sending' WHERE event_id = 'after-crash'",
      )
      .run();
    await reopened.close();
    reopened = reopen();
    await reopened.slack.flush();
    assert.equal(
      s.posts.length,
      2,
      "an uncertain send is never retried automatically",
    );
    assert.equal(
      reopened.channels.bindings(s.bob.id).items[0]!.delivery!.status,
      "uncertain",
    );
  } finally {
    await reopened?.close();
    await s.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Slack flush retains parallel sends until every transport settles after a cleanup failure", async (t) => {
  const s = await setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const secondClose = new Promise<void>((resolve) => { entered = resolve; });
  let flushing: Promise<void> | undefined;
  try {
    await s.pair();
    await s.pair("pair-second", { user: "U222222" });
    await s.post(s.event("parallel-one", "one"));
    await s.post(s.event("parallel-two", "two", { user: "U222222" }));
    await Promise.all(s.p.runs.page(s.bob.id).items.map((run) => s.p.runs.wait(s.bob.id, run.id)));
    let closed = 0, settled = false;
    const close = Agent.prototype.close;
    const transport = t.mock.method(Agent.prototype, "close", async function (this: Agent) {
      const position = ++closed;
      await new Promise<void>((resolve, reject) => {
        // Undici's Promise overload calls this.close(callback); enter the callback branch without re-entering this injected failure.
        Reflect.apply(close, this, [(error: Error | null) => error ? reject(error) : resolve()]);
      });
      if (position === 1) throw new Error("synthetic_transport_cleanup_failed");
      entered();
      await held;
    });
    flushing = s.p.slack.flush();
    void flushing.then(() => { settled = true; }, () => { settled = true; });
    await secondClose;
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      assert.equal(settled, false, "a failed peer must not release ownership of an unfinished send");
    } finally {
      release();
      await assert.rejects(flushing, /cleanup/i);
      transport.mock.restore();
    }
    assert.equal(closed, 2);
    assert.equal(s.p.channels.bindings(s.bob.id).items.every((binding) => binding.delivery?.status === "sent"), true);
  } finally {
    release();
    await flushing?.catch(() => {});
    await s.close();
  }
});

test("platform shutdown attempts every owned cleanup even when Slack and an Extension fail", async () => {
  const s = await setup();
  const order: string[] = [];
  const failures = [new Error("slack_cleanup_failed"), new Error("extension_cleanup_failed")];
  const services = [
    ["slack", s.p.slack],
    ["channels", s.p.channels],
    ["invocations", s.p.invocations],
    ["runs", s.p.runs],
    ["extensions", s.p.extensionHosts],
  ] as const;
  for (const [name, service] of services) {
    const close = service.close.bind(service);
    service.close = async () => {
      order.push(name);
      await close();
      if (name === "slack") throw failures[0];
      if (name === "extensions") throw failures[1];
    };
  }
  try {
    const closing = s.p.close();
    assert.equal(s.p.close(), closing);
    await assert.rejects(closing, (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, failures);
      return true;
    });
    assert.deepEqual(order, ["slack", "channels", "invocations", "runs", "extensions"]);
    assert.equal(s.p.db.open, false);
  } finally {
    await s.close();
  }
});
