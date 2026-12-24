import { unzipSync } from "fflate";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { runBrowserFlows } from "./flows.mjs";
import { samples } from "./locales/zh-CN.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url)),
  artifactRoot = await mkdtemp(join(tmpdir(), "ganyx-browser-check-"));
console.log(`Browser artifacts: ${artifactRoot}`);
const node = process.execPath,
  children = [];
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
const apiPort = await freePort(),
  webPort = await freePort(),
  web = `http://127.0.0.1:${webPort}`,
  session = `ganyx-${process.pid}`;
const apiDocument = JSON.parse(
  await readFile(resolve(root, "docs/openapi.json"), "utf8"),
);
const operations = Object.entries(apiDocument.paths).flatMap(([path, item]) =>
  Object.entries(item)
    .filter(([, operation]) => operation?.operationId)
    .map(([method, operation]) => ({
      path,
      method: method.toUpperCase(),
      id: operation.operationId,
      external:
        operation.security?.some(
          (scheme) =>
            "webhookSignature" in scheme || "slackSignature" in scheme || "giteaSignature" in scheme,
        ) ?? false,
    })),
);
function start(args, options = {}) {
  const child = spawn(node, args, {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  children.push(child);
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });
  return { child, finished, output: () => output };
}
const cliPath = resolve(root, "node_modules/@playwright/cli/playwright-cli.js");
async function cli(...args) {
  const command = start([cliPath, `-s=${session}`, ...args], {
    cwd: artifactRoot,
  });
  const timeout = setTimeout(() => command.child.kill("SIGTERM"), 120000);
  try {
    const code = await command.finished;
    if (code !== 0) throw new Error(command.output());
    return command.output();
  } finally {
    clearTimeout(timeout);
  }
}
async function until(check, description) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(description);
}
try {
  const fixture = start(
    ["--import", "tsx", "tests/browser/server-fixture.ts"],
    {
      env: {
        ...process.env,
        GANYX_BROWSER_API_PORT: String(apiPort),
        GANYX_BROWSER_ORIGIN: web,
      },
    },
  );
  const config = await until(
    () =>
      fixture
        .output()
        .split("\n")
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return undefined;
          }
        })
        .find((value) => value?.modelBaseURL),
    "fixture failed to start: " + fixture.output(),
  );
  const vite = start(
    [
      resolve(root, "node_modules/vite/bin/vite.js"),
      "--host",
      "127.0.0.1",
      "--port",
      String(webPort),
      "--strictPort",
    ],
    {
      cwd: resolve(root, "apps/web"),
      env: { ...process.env, GANYX_API_ORIGIN: config.api },
    },
  );
  await until(
    async () =>
      fetch(web + "/health")
        .then((response) => response.ok)
        .catch(() => false),
    "Vite failed to start: " + vite.output(),
  );
  await writeFile(
    join(artifactRoot, "flow.js"),
    `async page => { return await (${runBrowserFlows.toString()})(page, ${JSON.stringify({ ...config, artifactRoot, operations, samples })}); }`,
  );
  await cli(
    "open",
    web,
    ...(process.env.GANYX_BROWSER_HEADED === "true" ? ["--headed"] : []),
  );
  const result = await cli(
    "run-code",
    "--filename",
    join(artifactRoot, "flow.js"),
  );
  const project = unzipSync(await readFile(join(artifactRoot, "project.zip")));
  if (Object.keys(project).length !== 3 || !Buffer.from(project['todo/src/app.js']).toString().endsWith('const KEY="today";')
    || Buffer.from(project['todo/README.md']).toString() !== samples.projectReadme) throw new Error('Project ZIP content mismatch');
  const report = await readFile(join(artifactRoot, "downloaded-report.html"), "utf8");
  if (!report.includes('const KEY="daily-todos"') || !report.includes('if(e.key==="Enter")'))
    throw new Error("Downloaded HTML must retain storage names and keyboard comparisons");
  const reply = await readFile(join(artifactRoot, "reply.html"), "utf8");
  if (reply !== samples.webReplyPrefix + report + "</body></html>")
    throw new Error("Downloaded text reply must match the model output exactly");
  await writeFile(join(artifactRoot, "result.txt"), result);
  const summary = result
    .split("### Ran Playwright code")[0]
    .replace(/^### Result\n/, "")
    .trim();
  await writeFile(join(artifactRoot, "result.json"), summary);
  console.log(summary);
  console.log(`Browser artifacts: ${artifactRoot}`);
} catch (error) {
  await writeFile(join(artifactRoot, "failure.txt"), String(error));
  console.error(await cli("snapshot").catch(() => "snapshot unavailable"));
  await cli("screenshot").catch(() => undefined);
  throw error;
} finally {
  await cli("close").catch(() => undefined);
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  const timer = setTimeout(() => {
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
  }, 5000);
  timer.unref();
}
