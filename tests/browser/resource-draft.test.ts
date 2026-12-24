import test from "node:test";
import assert from "node:assert/strict";
import {
  createDraft,
  draftSpec,
  buildSpec,
  importPluginFiles,
} from "../../apps/web/src/resource-draft";

test("an incomplete guided draft can enter advanced editing without weakening save validation", () => {
  for (const kind of [
    "http",
    "openapi",
    "mcp",
    "plugin",
    "extension",
  ] as const) {
    const draft = createDraft(kind);
    assert.equal(draftSpec(draft).kind, kind);
    assert.throws(() => buildSpec(draft));
  }
});

test("guided HTTP authoring preserves advanced limits and rejects invalid JSON and write-as-read", () => {
  const draft = createDraft("http");
  draft.baseURL = "https://example.com/api";
  draft.path = "status";
  draft.base = { ...draft.base, timeoutMs: 4000 };
  assert.equal(buildSpec(draft).kind, "http");
  assert.equal((buildSpec(draft) as { timeoutMs: number }).timeoutMs, 4000);
  assert.throws(() => buildSpec({ ...draft, input: "{broken" }), /JSON/);
  assert.throws(() => buildSpec({ ...draft, method: "POST" }));
});

test("standard Plugin and native Extension keep distinct native contracts", () => {
  const plugin = createDraft("plugin");
  plugin.files = JSON.stringify({
    "plugin.json": '{"name":"ops"}',
    "skills/status/SKILL.md": "Status",
  });
  plugin.selection = '["ops:skill:status"]';
  plugin.toolName = "ops";
  assert.equal(buildSpec(plugin).kind, "plugin");
  assert.throws(() => buildSpec({ ...plugin, selection: "[]" }));
  const extension = createDraft("extension");
  extension.pluginId = "@example/status";
  extension.version = "1.0.0";
  assert.deepEqual(buildSpec(extension), {
    kind: "extension",
    pluginId: "@example/status",
    version: "1.0.0",
    configuration: {},
    contributions: [],
  });
});

test("directory import strips exactly the selected root, validates paths and UTF-8, and bounds before reading", async () => {
  const file = (path: string, contents: string) => ({
    webkitRelativePath: path,
    name: path.split("/").at(-1)!,
    size: contents.length,
    arrayBuffer: async () => new TextEncoder().encode(contents).buffer,
  });
  assert.deepEqual(
    await importPluginFiles([
      file("ops/plugin.json", "{}"),
      file("ops/skills/read/SKILL.md", "Read"),
    ]),
    { "plugin.json": "{}", "skills/read/SKILL.md": "Read" },
  );
  await assert.rejects(importPluginFiles([file("ops/../plugin.json", "{}")]));
  await assert.rejects(importPluginFiles([file("ops/.env", "secret")]));
  await assert.rejects(
    importPluginFiles([
      {
        ...file("ops/a", ""),
        size: 600_000,
        arrayBuffer: async () => {
          throw new Error("must not read");
        },
      },
    ]),
    /size/i,
  );
  await assert.rejects(
    importPluginFiles([
      {
        ...file("ops/a", ""),
        arrayBuffer: async () => new Uint8Array([255]).buffer,
      },
    ]),
    /UTF|encoded|encoding/i,
  );
});

test("resource draft errors follow the selected locale", async () => {
  const draft = createDraft("http");
  assert.throws(() => buildSpec({ ...draft, input: "{" }, "en"), /Tool input Schema/);
  const { translate } = await import("../../apps/web/src/i18n");
  assert.throws(() => buildSpec({ ...draft, input: "{" }, "zh-CN"), (error: Error) => error.message.includes(translate("zh-CN", "resources.inputSchema")));
  await assert.rejects(importPluginFiles([], "en"), /1–256/);
  await assert.rejects(importPluginFiles([], "zh-CN"), (error: Error) => error.message === translate("zh-CN", "resources.fileCountError"));
});

test("resource messages have matching keys and placeholders", async () => {
  const { resources: en } = await import("../../apps/web/src/locales/en.resources");
  const { resources: zh } = await import("../../apps/web/src/locales/zh-CN.resources");
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    const placeholders = (message: string) => [...message.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), key);
  }
});

test("changing locale does not change imported files or resource specifications", async () => {
  const { resources } = await import("../../apps/web/src/locales/zh-CN.resources");
  const content = resources["resources.title"];
  const bytes = new TextEncoder().encode(content);
  const file = { name: "description.txt", webkitRelativePath: "plugin/description.txt", size: bytes.length, arrayBuffer: async () => bytes.buffer };
  const enFiles = await importPluginFiles([file], "en");
  const zhFiles = await importPluginFiles([file], "zh-CN");
  assert.deepEqual(enFiles, zhFiles);
  assert.equal(enFiles["description.txt"], content);
  const draft = createDraft("plugin");
  draft.files = JSON.stringify(enFiles);
  assert.deepEqual(draftSpec(draft, "en"), draftSpec(draft, "zh-CN"));
});
