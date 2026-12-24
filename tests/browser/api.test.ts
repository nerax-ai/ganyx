import test from "node:test";
import assert from "node:assert/strict";
import {
  createApi,
  collectPages,
  RequestError,
  result,
} from "../../apps/web/src/api";
import { chinese } from "../../apps/web/src/i18n";

test("transport preserves a buffered Request body and injects CSRF without turning it into a streaming upload", async () => {
  let request: Request | undefined;
  const api = createApi(
    () => {},
    "http://localhost",
    async (input) => {
      request = input as Request;
      return new Response("{}", {
        headers: { "content-type": "application/json" },
      });
    },
  );
  api.setCsrf("synthetic-csrf");
  await api.transport(
    new Request("http://localhost/v1/agents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"name":"test"}',
    }),
  );
  assert.equal(request!.headers.get("x-csrf-token"), "synthetic-csrf");
  assert.equal(await request!.text(), '{"name":"test"}');
  assert.equal(request!.credentials, "same-origin");
  assert.equal(request!.redirect, "error");
});
test("cross-origin calls are rejected and unauthorized access clears CSRF while login failure does not reset the app", async () => {
  let resets = 0,
    header: string | null = null;
  const api = createApi(
    () => resets++,
    "http://localhost",
    async (input) => {
      header = (input as Request).headers.get("x-csrf-token");
      return new Response("{}", { status: 401 });
    },
  );
  api.setCsrf("csrf");
  await assert.rejects(
    api.transport("https://other.example/v1/runs"),
    /Cross-origin/,
  );
  await api.transport("/v1/auth/login", { method: "POST", body: "{}" });
  assert.equal(resets, 0);
  assert.equal(header, "csrf");
  await api.transport("/v1/auth/me");
  assert.equal(resets, 1);
  await api.transport("/v1/agents", { method: "POST", body: "{}" });
  assert.equal(header, null);
});
test("a late unauthorized response from an old session cannot clear the next user's session", async () => {
  let resets = 0;
  const pending = Promise.withResolvers<Response>();
  const api = createApi(
    () => resets++,
    "http://localhost",
    () => pending.promise,
  );
  api.setCsrf("old-session");
  const request = api.transport("/v1/runs");
  api.clear();
  api.setCsrf("next-session");
  pending.resolve(new Response("{}", { status: 401 }));
  await request;
  assert.equal(resets, 0);
});
test("pagination does not truncate selections and server errors stay actionable", async () => {
  assert.deepEqual(
    await collectPages(async (cursor) =>
      cursor ? { items: [2] } : { items: [1], nextCursor: "next" },
    ),
    [1, 2],
  );
  await assert.rejects(
    collectPages(async () => ({ items: [], nextCursor: "same" })),
    /cursor repeated/,
  );
  assert.throws(
    () =>
      result({
        response: new Response("{}", { status: 403 }),
        error: { error: { code: "denied", message: chinese['shell.platformOverview'] } },
      }),
    (error: unknown) =>
      error instanceof RequestError &&
      error.code === "denied" &&
      error.message === chinese['shell.platformOverview'],
  );
});
