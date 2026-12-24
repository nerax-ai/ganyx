import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { apiDocument } from "../api-document";
import { createPlatform } from "./platform";
import { createApp } from "./app";
import type { Channel } from "@ganyx/contracts";

const secret = "synthetic-channel-api-signing-key-123456";
const signed = (
  body: string | Uint8Array,
  timestamp = String(Math.floor(Date.now() / 1000)),
) => ({
  "content-type": "application/json",
  "x-ganyx-timestamp": timestamp,
  "x-ganyx-signature": `sha256=${createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`,
});
async function fixture() {
  const p = createPlatform({
    databasePath: ":memory:",
    publicOrigin: "https://ganyx.example",
    masterKey: new Uint8Array(32).fill(5),
    executor: {
      async execute(request) {
        return { text: `answer:${request.input}`, messages: [] };
      },
    },
  });
  const alice = await p.identity.createUser(
    "channel-owner",
    "channel-api-password-123",
  );
  const bob = await p.identity.createUser(
    "channel-caller",
    "channel-api-password-123",
  );
  const token = p.identity.createSession(alice.id).token,
    other = p.identity.createSession(bob.id).token;
  const agent = p.agents.create(bob.id, {
    name: "bot",
    description: "",
    definition: {
      instructions: "Answer",
      inputSchema: { type: "string" },
      resources: [],
      capabilities: [],
    },
  });
  p.agents.publish(bob.id, agent.id, "private");
  const connection = p.connections.create(bob.id, {
    name: "model",
    model: "own-model",
    protocol: "openai-chat",
    baseURL: "https://llm.example/v1",
    apiKey: "synthetic-model-key",
    capabilities: [],
  });
  const instance = p.instances.create(bob.id, {
    name: "personal",
    agentId: agent.id,
    connectionId: connection.id,
  });
  const app = createApp(p);
  const call = (
    path: string,
    method = "GET",
    body?: unknown,
    bearer = token,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { p, app, alice, bob, token, other, agent, instance, call };
}

test("channel management and pairing APIs use caller ownership, CSRF and generated response contracts", async () => {
  const s = await fixture();
  try {
    const document = await apiDocument(),
      id = "https://ganyx.example/channel-contract";
    const ajv = new Ajv2020({ strict: false });
    addFormats(ajv, { mode: "fast" });
    ajv.addSchema({ ...document, $id: id });
    const call = async (
      path: string,
      method = "GET",
      body?: unknown,
      bearer = s.token,
    ) => {
      const response = await s.call(path, method, body, bearer);
      const pattern = Object.keys(document.paths!).find((candidate) =>
        new RegExp("^" + candidate.replace(/\{[^}]+\}/g, "[^/]+") + "$").test(
          path,
        ),
      );
      assert.ok(
        pattern,
        `channel operation must have an actual OpenAPI contract: ${path}`,
      );
      if (response.status !== 204) {
        const pointer = [
          "paths",
          pattern,
          method.toLowerCase(),
          "responses",
          String(response.status),
          "content",
          "application/json",
          "schema",
        ]
          .map((part) => part.replace(/~/g, "~0").replace(/\//g, "~1"))
          .join("/");
        const validate = ajv.compile({ $ref: `${id}#/${pointer}` });
        assert.ok(
          validate(await response.clone().json()),
          ajv.errorsText(validate.errors),
        );
      }
      return response;
    };
    assert.equal((await s.app.request("/v1/channels")).status, 401);
    const created = await call("/v1/channels", "POST", {
      name: "team-chat",
      signingSecret: secret,
    });
    assert.equal(created.status, 201);
    const channel = (await created.json()) as Channel;
    assert.ok(!JSON.stringify(channel).includes(secret));
    assert.equal((await call(`/v1/channels/${channel.id}`)).status, 200);
    assert.equal((await call("/v1/channels")).status, 200);
    assert.equal(
      (await call(`/v1/channels/${channel.id}`, "PATCH", { name: "renamed" }))
        .status,
      200,
    );
    assert.equal(
      (await call(`/v1/channels/${channel.id}`, "GET", undefined, s.other))
        .status,
      404,
    );
    assert.equal(
      (
        await call(
          `/v1/channels/${channel.id}`,
          "PATCH",
          { enabled: false },
          s.other,
        )
      ).status,
      404,
    );
    const pairing = await call(
      "/v1/channel-pairings",
      "POST",
      { channelId: channel.id, instanceId: s.instance.id },
      s.other,
    );
    assert.equal(pairing.status, 201);
    const { code } = await pairing.json();
    assert.match(code, /^gp_/);
    assert.equal(
      (
        await call("/v1/channel-pairings", "POST", {
          channelId: channel.id,
          instanceId: s.instance.id,
        })
      ).status,
      404,
    );
    const body = JSON.stringify({
      id: "pair-http",
      type: "pair",
      actor: "bob",
      conversation: "group",
      code,
    });
    assert.equal(
      (
        await s.app.request(`/webhooks/channels/${channel.id}`, {
          method: "POST",
          headers: signed(body),
          body,
        })
      ).status,
      202,
    );
    const bindings = await (
      await call("/v1/channel-bindings", "GET", undefined, s.other)
    ).json();
    assert.equal(bindings.items.length, 1);
    assert.equal(
      (await (await call("/v1/channel-bindings")).json()).items.length,
      0,
    );
    assert.equal(
      (await call(`/v1/channel-bindings/${bindings.items[0].id}`, "DELETE"))
        .status,
      404,
    );
    const appToken = s.p.tokens.create(s.bob.id, {
      name: "limited",
      agentIds: [s.agent.id],
      scopes: ["runs:read", "runs:write"],
    }).token;
    for (const [path, method] of [
      ["/v1/channels", "GET"],
      ["/v1/channel-bindings", "GET"],
      ["/v1/channel-pairings", "POST"],
    ]) {
      assert.equal(
        (
          await call(
            path!,
            method!,
            method === "POST"
              ? { channelId: channel.id, instanceId: s.instance.id }
              : undefined,
            appToken,
          )
        ).status,
        403,
      );
    }
    const cookieHeaders = {
      cookie: `__Host-ganyx_session=${s.other}`,
      "content-type": "application/json",
      origin: "https://ganyx.example",
    };
    const pairBody = JSON.stringify({
      channelId: channel.id,
      instanceId: s.instance.id,
    });
    assert.equal(
      (
        await s.app.request("/v1/channel-pairings", {
          method: "POST",
          headers: cookieHeaders,
          body: pairBody,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await s.app.request("/v1/channel-pairings", {
          method: "POST",
          headers: { ...cookieHeaders, "x-csrf-token": s.p.auth.csrf(s.other) },
          body: pairBody,
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await call(
          `/v1/channel-bindings/${bindings.items[0].id}`,
          "DELETE",
          undefined,
          s.other,
        )
      ).status,
      204,
    );
    assert.equal(
      (await call(`/v1/channels/${channel.id}`, "PATCH", { enabled: false }))
        .status,
      200,
    );
    assert.equal(
      (
        await call(
          "/v1/channel-pairings",
          "POST",
          { channelId: channel.id, instanceId: s.instance.id },
          s.other,
        )
      ).status,
      409,
    );
    const pairContract =
      document.paths["/v1/channel-pairings"].post.responses["201"].content[
        "application/json"
      ].schema;
    assert.ok(
      !JSON.stringify(pairContract).includes("writeOnly"),
      "the once-returned pairing code must not be hidden from response clients",
    );
  } finally {
    await s.p.close();
  }
});

test(
  "real HTTP webhooks verify exact bounded bytes before parsing and invoke the same caller-owned Run API",
  { timeout: 10_000 },
  async () => {
    const s = await fixture();
    const server = serve({
      fetch: s.app.fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const channel = s.p.channels.create(s.alice.id, {
        name: "http-chat",
        signingSecret: secret,
      });
      const endpoint = `${base}/webhooks/channels/${channel.id}`;
      const post = (
        body: string | Buffer<ArrayBuffer>,
        headers = signed(body),
      ) => fetch(endpoint, { method: "POST", headers, body });
      assert.equal(
        (await post("{malformed", signed("different"))).status,
        401,
        "invalid JSON with invalid signature must fail authentication first",
      );
      assert.equal((await post("{malformed")).status, 400);
      assert.equal((await post("{}", signed("{}", "1"))).status, 401);
      assert.equal((await post("x".repeat(65_537))).status, 413);
      const canonical = JSON.stringify({
        id: "invalid-utf8",
        type: "message",
        actor: "bob",
        conversation: "group",
        input: "�",
      });
      const canonicalBytes = Buffer.from(canonical),
        marker = canonicalBytes.indexOf(Buffer.from("�")),
        invalidBytes = Buffer.concat([
          canonicalBytes.subarray(0, marker),
          Buffer.from([0xff]),
          canonicalBytes.subarray(marker + 3),
        ]);
      assert.equal(
        (await post(invalidBytes, signed(canonical))).status,
        401,
        "distinct wire bytes must never inherit a replacement-character signature",
      );
      assert.equal(
        (await post(invalidBytes)).status,
        400,
        "authenticated but malformed UTF-8 must be rejected before admission",
      );
      const code = s.p.channels.pair(s.bob.id, {
        channelId: channel.id,
        instanceId: s.instance.id,
      }).code;
      const paired = JSON.stringify({
        id: "pair",
        type: "pair",
        actor: "bob",
        conversation: "group",
        code,
      });
      assert.equal((await post(paired)).status, 202);
      const body =
        '{ "id": "http-message", "type": "message", "actor": "bob", "conversation": "group", "input": "hello" }';
      assert.equal(
        (await post(JSON.stringify(JSON.parse(body)), signed(body))).status,
        401,
        "whitespace is part of the signature",
      );
      const response = await post(body);
      assert.equal(response.status, 202, await response.clone().text());
      assert.equal(response.headers.get("cache-control"), "no-store");
      const receipt = await response.json();
      assert.equal((await post(body)).status, 202);
      assert.equal((await (await post(body)).json()).runId, receipt.runId);
      const run = await s.p.runs.wait(s.bob.id, receipt.runId);
      assert.equal(run.text, "answer:hello");
      assert.equal(
        (
          await fetch(`${base}/v1/runs/${run.id}`, {
            headers: { authorization: `Bearer ${s.other}` },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(`${base}/v1/runs/${run.id}`, {
            headers: { authorization: `Bearer ${s.token}` },
          })
        ).status,
        404,
      );
      assert.equal(
        (await fetch(`${base}/v1/channels`, { headers: signed(body) })).status,
        401,
      );
      const injection = JSON.stringify({
        id: "authority",
        type: "message",
        actor: "bob",
        conversation: "group",
        input: "hello",
        ownerId: s.alice.id,
      });
      assert.equal((await post(injection)).status, 400);
      s.p.channels.revoke(
        s.bob.id,
        s.p.channels.bindings(s.bob.id).items[0]!.id,
      );
      assert.equal(
        (await post(body)).status,
        403,
        "replaying an old receipt after revocation must not expose its Run",
      );
    } finally {
      if ("closeAllConnections" in server) server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await s.p.close();
    }
  },
);
