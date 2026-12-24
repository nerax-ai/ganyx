import { createRoute, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import {
  channelBindingSchema,
  channelEventSchema,
  channelPairingSchema,
  channelReceiptSchema,
  channelSchema,
  createChannelPairingSchema,
  createChannelSchema,
  pageQuerySchema,
  pageSchema,
  updateChannelSchema,
  bindGiteaSchema,
} from "@ganyx/contracts";
import type { Platform } from "./platform";
import { ApiError } from "./errors";
import { idParams, input, json, responses, type ApiApp } from "./http";
import { slackEventEnvelopeSchema } from "./slack";
import { giteaEventSchema, giteaReceiptSchema } from "./gitea";

export function registerChannelRoutes(app: ApiApp, platform: Platform) {
  app.openapi(createRoute({ method: 'post', path: '/v1/channels/{id}/gitea-binding', operationId: 'bindGiteaChannel', tags: ['Channels'],
    request: { params: idParams, body: input(bindGiteaSchema) }, responses: responses(channelBindingSchema) }), async c =>
    c.json(await platform.gitea.bind(c.get('auth').user.id, c.req.valid('param').id, c.req.valid('json'), c.req.raw.signal), 201));
  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/channels",
      operationId: "listChannels",
      tags: ["Channels"],
      request: { query: pageQuerySchema },
      responses: responses(pageSchema(channelSchema)),
    }),
    (c) =>
      c.json(
        platform.channels.page(c.get("auth").user.id, c.req.valid("query")),
        200,
      ),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/channels",
      operationId: "createChannel",
      tags: ["Channels"],
      request: { body: input(createChannelSchema) },
      responses: responses(channelSchema),
    }),
    (c) =>
      c.json(
        platform.channels.create(c.get("auth").user.id, c.req.valid("json")),
        201,
      ),
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/channels/{id}",
      operationId: "getChannel",
      tags: ["Channels"],
      request: { params: idParams },
      responses: responses(channelSchema),
    }),
    (c) =>
      c.json(
        platform.channels.get(c.get("auth").user.id, c.req.valid("param").id),
        200,
      ),
  );
  app.openapi(
    createRoute({
      method: "patch",
      path: "/v1/channels/{id}",
      operationId: "updateChannel",
      tags: ["Channels"],
      request: { params: idParams, body: input(updateChannelSchema) },
      responses: responses(channelSchema),
    }),
    (c) =>
      c.json(
        platform.channels.update(
          c.get("auth").user.id,
          c.req.valid("param").id,
          c.req.valid("json"),
        ),
        200,
      ),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/channel-pairings",
      operationId: "createChannelPairing",
      tags: ["Channels"],
      request: { body: input(createChannelPairingSchema) },
      responses: responses(channelPairingSchema),
    }),
    (c) =>
      c.json(
        platform.channels.pair(c.get("auth").user.id, c.req.valid("json")),
        201,
      ),
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/channel-bindings",
      operationId: "listChannelBindings",
      tags: ["Channels"],
      request: { query: pageQuerySchema },
      responses: responses(pageSchema(channelBindingSchema)),
    }),
    (c) =>
      c.json(
        platform.channels.bindings(c.get("auth").user.id, c.req.valid("query")),
        200,
      ),
  );
  app.openapi(
    createRoute({
      method: "delete",
      path: "/v1/channel-bindings/{id}",
      operationId: "revokeChannelBinding",
      tags: ["Channels"],
      request: { params: idParams },
      responses: {
        ...responses(channelBindingSchema),
        204: { description: "Chat identity binding and application authorization revoked" },
      },
    }),
    (c) => {
      platform.channels.revoke(c.get("auth").user.id, c.req.valid("param").id);
      return c.body(null, 204);
    },
  );

  app.openAPIRegistry.registerComponent("securitySchemes", "webhookSignature", {
    type: "apiKey",
    in: "header",
    name: "x-ganyx-signature",
    description:
      'sha256=HMAC-SHA256(signingSecret, timestamp + "." + exactBody); also send x-ganyx-timestamp in Unix seconds; maximum clock skew is 5 minutes.',
  });
  const webhook = createRoute({
    method: "post",
    path: "/webhooks/channels/{id}",
    operationId: "receiveChannelWebhook",
    tags: ["Webhooks"],
    security: [{ webhookSignature: [] }],
    description:
      "External signature verification endpoint; cookies and application tokens cannot replace signatures. Raw request bytes are verified before parsing. The admission receipt contains no model result; query results through the user-authorized Run API.",
    request: {
      params: idParams,
      headers: z.object({
        "x-ganyx-timestamp": z.string(),
        "x-ganyx-signature": z.string(),
      }),
      body: input(channelEventSchema),
    },
    responses: {
      ...responses(channelReceiptSchema),
      202: {
        description: "Event processed or Run admitted",
        ...json(channelReceiptSchema),
      },
    },
  });
  // Register the same route contract without the automatic JSON validator: authentication must see untouched bytes first.
  app.openAPIRegistry.registerPath(webhook);
  app.post(
    webhook.getRoutingPath(),
    bodyLimit({
      maxSize: 65_536,
      onError: (c) =>
        c.json(
          {
            error: {
              code: "request_too_large",
              message: "Webhook request exceeds the size limit",
            },
          },
          413,
        ),
    }),
    async (c) => {
      const params = idParams.safeParse(c.req.param());
      if (!params.success)
        throw new ApiError("invalid_request", 400, "Invalid channel ID");
      return c.json(
        await platform.channels.receive(params.data.id, {
          body: new Uint8Array(await c.req.arrayBuffer()),
          headers: c.req.raw.headers,
        }),
        202,
      );
    },
  );
  app.openAPIRegistry.registerComponent("securitySchemes", "slackSignature", {
    type: "apiKey",
    in: "header",
    name: "x-slack-signature",
    description:
      'v0=HMAC-SHA256(Slack Signing Secret, "v0:" + timestamp + ":" + rawBody); also send x-slack-request-timestamp.',
  });
  app.openAPIRegistry.registerComponent('securitySchemes', 'giteaSignature', { type: 'apiKey', in: 'header', name: 'x-gitea-signature',
    description: 'HMAC-SHA256(secret, exact raw body), lowercase hexadecimal; Gitea does not sign delivery/event headers, so deduplication uses the original content.' });
  const gitea = createRoute({ method: 'post', path: '/webhooks/gitea/{id}', operationId: 'receiveGiteaWebhook', tags: ['Webhooks'],
    security: [{ giteaSignature: [] }], request: { params: idParams, headers: z.object({ 'x-gitea-signature': z.string(), 'x-gitea-event': z.string() }), body: input(giteaEventSchema) },
    responses: { ...responses(giteaReceiptSchema), 202: { description: 'Original event admitted or ignored by selection; does not imply model success', ...json(giteaReceiptSchema) } } });
  app.openAPIRegistry.registerPath(gitea);
  app.post(gitea.getRoutingPath(), bodyLimit({ maxSize: 65_536, onError: c => c.json({ error: { code: 'request_too_large', message: 'Gitea request exceeds the size limit' } }, 413) }), async c => {
    const params = idParams.safeParse(c.req.param());
    if (!params.success) throw new ApiError('invalid_request', 400, 'Invalid channel ID');
    return c.json(await platform.gitea.receive(params.data.id, new Uint8Array(await c.req.arrayBuffer()), c.req.raw.headers), 202);
  });
  const slackResponse = z.union([
    z.object({ ok: z.literal(true) }).strict(),
    z.object({ challenge: z.string() }).strict(),
  ]);
  const slack = createRoute({
    method: "post",
    path: "/webhooks/slack/{id}",
    operationId: "receiveSlackWebhook",
    tags: ["Webhooks"],
    security: [{ slackSignature: [] }],
    description:
      "Slack Events API raw-body signature endpoint; acknowledges promptly and sends final text in a controlled asynchronous reply.",
    request: {
      params: idParams,
      headers: z.object({
        "x-slack-request-timestamp": z.string(),
        "x-slack-signature": z.string(),
      }),
      body: input(slackEventEnvelopeSchema),
    },
    responses: responses(slackResponse),
  });
  app.openAPIRegistry.registerPath(slack);
  app.post(
    slack.getRoutingPath(),
    bodyLimit({
      maxSize: 65_536,
      onError: (c) =>
        c.json(
          {
            error: {
              code: "request_too_large",
              message: "Slack request exceeds the size limit",
            },
          },
          413,
        ),
    }),
    async (c) => {
      const params = idParams.safeParse(c.req.param());
      if (!params.success)
        throw new ApiError("invalid_request", 400, "Invalid channel ID");
      return c.json(
        await platform.slack.receive(
          params.data.id,
          new Uint8Array(await c.req.arrayBuffer()),
          c.req.raw.headers,
        ),
        200,
      );
    },
  );
}
