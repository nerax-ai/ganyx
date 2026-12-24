import { samples } from "./locales/zh-CN.mjs";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import {
  defineCortxPlugin,
  defineContributionBinding,
  WEB_EXTENSION,
  RUNTIME_COMMAND,
} from "@cortx/sdk";
import { createPlatform } from "../../apps/server/src/platform";
import { createApp } from "../../apps/server/src/app";
import { createKubernetesExtensions } from '../../apps/server/src/extensions/kubernetes';
import type { FiniteDecisionClient, FiniteDecisionRequest, FiniteDecisionResult } from '@synax-ai/sdk';

const reportFile = {
  name: 'browser-report.html', mediaType: 'text/html',
  content: '<script>window.__artifactExecuted=true;const KEY="daily-todos";localStorage.getItem(KEY);onkeydown=e=>{if(e.key==="Enter")save()}</script><p>private browser report</p>',
};

// A real platform and provider stack. Only the upstream model protocol is synthetic.
const port = Number(process.env.GANYX_BROWSER_API_PORT ?? 3094),
  publicOrigin = process.env.GANYX_BROWSER_ORIGIN ?? "http://127.0.0.1:5185";
const slackReplies: Record<string, unknown>[] = [];
const failureNotifications: Record<string, unknown>[] = [];
let approvalWrites = 0;
const upstream = createServer((req, res) => {
  void (async () => {
    if (req.url === '/notifications' || req.url === '/notification-status') {
      if (req.headers.authorization !== 'Bearer synthetic-tool-key') { res.writeHead(401).end(); return; }
      if (req.url === '/notifications' && req.method === 'POST') {
        let raw = ''; for await (const chunk of req) raw += chunk;
        failureNotifications.push(JSON.parse(raw));
        res.writeHead(204).end();
      } else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(failureNotifications));
      return;
    }
    if (req.url === '/api/v1/user') {
      if (req.headers.authorization !== 'Bearer synthetic-tool-key') { res.writeHead(401).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 202, login: 'browser-user' }));
      return;
    }
    if (req.url === '/apis/apps/v1/namespaces/default/deployments/api/scale') {
      if (req.headers.authorization !== 'Bearer synthetic-tool-key') { res.writeHead(401).end(); return; }
      if (req.method === 'PATCH') {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const patch = JSON.parse(raw);
        if (JSON.stringify(patch) !== JSON.stringify([{ op: 'test', path: '/metadata/resourceVersion', value: '41' }, { op: 'add', path: '/spec/replicas', value: 2 }])) { res.writeHead(409).end(); return; }
        approvalWrites++;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ metadata: { name: 'api', resourceVersion: '41' }, spec: { replicas: 2 } })); return;
    }
    if (req.url === "/write-status" || req.url === "/approval-writes") {
      if (req.headers.authorization !== "Bearer synthetic-tool-key") {
        res.writeHead(401).end();
        return;
      }
      if (req.url === "/write-status") {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        let raw = "";
        for await (const chunk of req) raw += chunk;
        if (raw !== "{}") {
          res.writeHead(400).end();
          return;
        }
        approvalWrites++;
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ count: approvalWrites, ok: true }));
      return;
    }
    if (req.url === "/api/chat.postMessage" || req.url === "/slack-replies") {
      if (
        req.headers.authorization !== "Bearer synthetic-browser-slack-token"
      ) {
        res.writeHead(401).end();
        return;
      }
      if (req.method === "POST" && req.url === "/api/chat.postMessage") {
        let body = "";
        for await (const chunk of req) body += chunk;
        slackReplies.push(JSON.parse(body));
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: true, ts: "100.009" }));
      } else
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(slackReplies));
      return;
    }
    if (req.method === "GET" && req.url === "/status") {
      if (req.headers.authorization !== "Bearer synthetic-tool-key") {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"healthy","fixture":true}');
      return;
    }
    const anthropic = req.url === "/v1/messages";
    if (
      !(anthropic && req.headers["x-api-key"] === "synthetic-browser-key") &&
      !(
        req.url === "/v1/chat/completions" &&
        req.headers.authorization === "Bearer synthetic-browser-key"
      )
    ) {
      res.writeHead(401).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as {
      messages: { role: string; content: unknown }[];
      tools?: { function: { name: string } }[];
    };
    const history = JSON.stringify(body.messages);
    const webReply = history.includes('[BROWSER-WEB-REPLY]');
    const continuation = history.includes('[BROWSER-CONTINUE-3]')
      ? history.includes('[BROWSER-CONTINUE-2]') && history.includes('context-two') ? 'context-three' : 'context-missing'
      : history.includes('[BROWSER-CONTINUE-2]')
        ? history.includes('[BROWSER-CONTINUE-1]') && history.includes('context-one') ? 'context-two' : 'context-missing'
        : history.includes('[BROWSER-CONTINUE-1]') ? 'context-one' : '';
    const markdown = continuation
      ? `\n\n- **${continuation}**\n\n\`kubectl get pods\`${samples.markdownTable}`
      : '';
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (anthropic) {
      const event = (type: string, value: Record<string, unknown>) => {
        if (!res.destroyed)
          res.write(
            `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`,
          );
      };
      event("message_start", {
        message: {
          id: "browser-fixture",
          model: "browser-model",
          usage: { input_tokens: 20 },
        },
      });
      event("content_block_start", {
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      });
      event("content_block_delta", {
        index: 0,
        delta: { type: "thinking_delta", thinking: samples.reasoning },
      });
      event("content_block_stop", { index: 0 });
      const tools = body.tools as unknown as { name: string }[] | undefined;
      if (
        tools?.length &&
        !JSON.stringify(body.messages).includes("tool_result")
      ) {
        const tool = (history.includes('[PROJECT-ZIP]') ? tools.find(tool => tool.name === 'save_project') : undefined) ?? tools.find((tool) => tool.name === "agent") ?? tools.find((tool) => tool.name === 'save_artifact') ?? tools.find((tool) => tool.name === "service_status");
        if (!tool) throw new Error("expected HTTP tool was not exposed");
        const input = tool.name === 'agent'
          ? { prompt: 'Check the HTTP service status.', description: samples.childDescription, run_in_background: true }
          : tool.name === 'save_project'
            ? { name: 'todo', files: [
              { path: 'index.html', content: samples.projectIndex },
              { path: 'src/app.js', content: '// ' + 'a'.repeat(900) + '\nconst KEY="today";' },
              { path: 'README.md', content: samples.projectReadme },
            ] }
            : tool.name === 'save_artifact' ? reportFile : {};
        event("content_block_start", {
          index: 1,
          content_block: {
            type: "tool_use",
            id: tool.name === 'agent' ? 'browser-child' : 'browser-tool-1',
            name: tool.name,
            input: {},
          },
        });
        event("content_block_delta", {
          index: 1,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
        });
        event("content_block_stop", { index: 1 });
        event("message_delta", {
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 10 },
        });
        event("message_stop", {});
        res.end();
        return;
      }
      event("content_block_start", {
        index: 1,
        content_block: { type: "text", text: "" },
      });
      event("content_block_delta", {
        index: 1,
        delta: { type: "text_delta", text: webReply ? samples.webReplyPrefix : samples.firstChunk },
      });
      await delay(
        JSON.stringify(body.messages).includes("slow") ? 15000 : 1800,
      );
      event("content_block_delta", {
        index: 1,
        delta: { type: "text_delta", text: webReply ? reportFile.content + "</body></html>" : samples.secondChunk + markdown },
      });
      event("content_block_stop", { index: 1 });
      event("message_delta", {
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 10 },
      });
      event("message_stop", {});
      res.end();
      return;
    }
    const frame = (delta: unknown, finish: string | null = null) => {
      if (!res.destroyed)
        res.write(
          `data: ${JSON.stringify({ id: "browser-fixture", model: "browser-model", choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 20, completion_tokens: 10 } } : {}) })}\n\n`,
        );
    };
    frame({ reasoning_content: samples.reasoning });
    if (body.tools?.some(tool => tool.function.name === 'agent') && !body.messages.some(message => message.role === 'tool')) {
      frame({ tool_calls: [{ index: 0, id: 'browser-child', type: 'function', function: { name: 'agent', arguments: JSON.stringify({ prompt: 'Check the HTTP service status.', description: samples.childDescription, run_in_background: true }) } }] });
      frame({}, 'tool_calls'); res.end('data: [DONE]\n\n'); return;
    }
    if (
      body.tools?.length &&
      !body.messages.some((message) => message.role === "tool")
    ) {
      const tool = body.tools.find(tool => tool.function.name === 'k8s_scale') ?? body.tools.find(tool => tool.function.name === 'save_artifact') ?? body.tools.find(
        (tool) => tool.function.name === "service_status",
      );
      if (!tool) throw new Error("expected HTTP tool was not exposed");
      frame({
        tool_calls: [
          {
            index: 0,
            id: "browser-tool-1",
            type: "function",
            function: { name: tool.function.name, arguments: tool.function.name === 'k8s_scale' ? JSON.stringify({ resource: 'deployments', namespace: 'default', name: 'api', resourceVersion: '41', replicas: 2 }) : tool.function.name === 'save_artifact' ? JSON.stringify(reportFile) : "{}" },
          },
        ],
      });
      frame({}, "tool_calls");
      res.end("data: [DONE]\n\n");
      return;
    }
    frame({ content: samples.firstChunk });
    await delay(JSON.stringify(body.messages).includes("slow") ? 15000 : 1800);
    frame({ reasoning_content: samples.protocolReasoning });
    frame({ content: samples.secondChunk + markdown });
    frame({}, "stop");
    res.end("data: [DONE]\n\n");
  })().catch(() => {
    if (!res.destroyed) res.destroy();
  });
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const address = upstream.address();
if (!address || typeof address === "string")
  throw new Error("upstream not listening");
const modelOrigin = `http://127.0.0.1:${address.port}`;
const root = await mkdtemp(join(tmpdir(), "ganyx-browser-"));
const source = `export function activate(host) {
  for (const id of ['view','panel','settings','user','assistant','tool','toolMatch']) host.register(id, ({element,configure,projection}) => {
    const label = document.createElement('p'); label.textContent = id === 'toolMatch' ? 'Native tool: ' + projection.event?.type : 'Native ' + id + ' ready'; element.append(label);
    if (id === 'toolMatch' && projection.event?.type === 'tool_result') { const result = document.createElement('pre'); result.textContent = JSON.stringify(projection.event.result); element.append(result); }
    if (id === 'settings') { const button = document.createElement('button'); button.textContent = 'Save personal extension configuration'; button.addEventListener('click', () => void configure({label:'Personal'}).catch(() => { label.textContent='Configuration failed'; })); element.append(button); }
    return { update(next) { if (id === 'assistant' && next.event?.content) label.textContent = 'Native assistant: ' + next.event.content; }, dispose() { element.replaceChildren(); } };
  });
}`;
await writeFile(join(root, "ui.js"), source);
const pluginId = "@example/browser";
const plugin = defineCortxPlugin({
  manifest: {
    manifestVersion: 1,
    id: pluginId,
    version: "1.0.0",
    name: "Browser example",
    runtime: { main: "inline" },
    contributes: {
      [WEB_EXTENSION]: [{ id: "web", executable: true }],
      [RUNTIME_COMMAND]: [{ id: "command", executable: true }],
    },
    config: { fields: [{ name: "label", type: "string", default: "Shared" }] },
  },
  setup(ctx) {
    ctx.bind(
      defineContributionBinding(WEB_EXTENSION, "web", () => ({
        entry: "main",
        items: [
          {
            id: "view",
            kind: "view",
            scope: "application",
            title: `Native view:${ctx.configuration.label}`,
          },
          {
            id: "panel",
            kind: "panel",
            scope: "session",
            title: "Native panel",
          },
          {
            id: "settings",
            kind: "settings",
            scope: "application",
            title: "Native settings",
          },
          {
            id: "user",
            kind: "message",
            match: "user",
            scope: "session",
            title: "User renderer",
          },
          {
            id: "assistant",
            kind: "message",
            match: "assistant",
            scope: "session",
            title: "Assistant renderer",
          },
          {
            id: "tool",
            kind: "message",
            match: "tool",
            scope: "session",
            title: "Tool renderer",
          },
          {
            id: "toolMatch",
            kind: "tool",
            match: "service_status",
            scope: "session",
            title: "Status tool renderer",
          },
        ],
      })),
    );
    ctx.bind(
      defineContributionBinding(RUNTIME_COMMAND, "command", () => ({
        name: "browser_status",
        description: "Fixture native command",
        async handler() {},
      })),
    );
  },
});
const platform = createPlatform({
  databasePath: join(root, "db.sqlite"),
  workspaceRoot: join(root, "workspaces"),
  masterKey: randomBytes(32),
  publicOrigin,
  registrationEnabled: true,
  network: { allowedPrivateOrigins: [modelOrigin] },
  slack: { apiBaseURL: `${modelOrigin}/api/` },
  decision: { model: 'browser-decision', client: { async decide(request: FiniteDecisionRequest): Promise<FiniteDecisionResult> {
    const selected = request.candidates.find(item => {
      try { return JSON.parse(item.description).id === 'clarify'; } catch { return false; }
    }) ?? request.candidates[0]!;
    return { status: 'selected', model: 'browser-decision', choice: selected.id, confidence: 0.95, probabilities: { [selected.id]: 1 }, usage: { inputTokens: 5, outputTokens: 1 } };
  } } as FiniteDecisionClient },
  extensions: [plugin, ...createKubernetesExtensions({allowedPrivateOrigins:[modelOrigin]})],
  extensionAssets: [
    {
      pluginId,
      version: "1.0.0",
      reference: `${pluginId}/web`,
      root,
      files: [
        {
          id: "main",
          file: "ui.js",
          mediaType: "text/javascript",
          sha256: createHash("sha256").update(source).digest("hex"),
        },
      ],
    },
  ],
});
if (process.env.GANYX_BROWSER_K8S === '1') {
  // Disposable protocol-fixture identities; never imported into a real platform database.
  const owner = await platform.identity.createUser('k8s-browser', 'synthetic-browser-password');
  platform.connections.create(owner.id, { name: 'fixture-model', protocol: 'openai-chat', model: 'browser-model', baseURL: `${modelOrigin}/v1`, apiKey: 'synthetic-browser-key', capabilities: ['tools'] });
  platform.toolConnections.create(owner.id, { name: 'fixture-cluster', kind: 'kubernetes', origin: modelOrigin, configuration: { namespaces: 'default', access: 'read-write' }, secrets: { token: 'synthetic-tool-key' } });
}
const adminAccount=await platform.identity.createUser('browser-operator','synthetic-browser-password');
platform.identity.bootstrapAdmin(adminAccount.id);
const server = serve(
  { hostname: "127.0.0.1", port, fetch: createApp(platform).fetch },
  () => {
    console.log(
      JSON.stringify({
        api: `http://127.0.0.1:${port}`,
        web: publicOrigin,
        modelBaseURL: `${modelOrigin}/v1`,
        toolBaseURL: modelOrigin,
        syntheticApiKey: "synthetic-browser-key",
      }),
    );
  },
);
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void (async () => {
      if (stopping) return;
      stopping = true;
      await platform.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    })().catch(() => {
      process.exitCode = 1;
    });
  });
