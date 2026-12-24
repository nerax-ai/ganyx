import { cp, lstat, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createActionSources } from './legacy-actions-sources.mjs';

try {
  const [engineFile, bundleRoot, workflowFile, policyFile] = process.argv.slice(2);
  if (!engineFile || !isAbsolute(engineFile) || !bundleRoot || !isAbsolute(bundleRoot) || !workflowFile || isAbsolute(workflowFile) || workflowFile.split(/[\\/]/).some(part => !part || part === '..')) throw new Error();
  let raw = '';
  for await (const chunk of process.stdin) { raw += chunk; if (Buffer.byteLength(raw) > 129_000) throw new Error(); }
  const request = JSON.parse(raw);
  if (!request.scope || ['ownerId', 'sessionId', 'runId'].some(key => typeof request.scope[key] !== 'string')) throw new Error();
  const engine = await import(pathToFileURL(engineFile).href), workdir = join(process.cwd(), 'workspace'), outputDir = join(process.cwd(), 'results');
  let files = 0, bytes = 0;
  await cp(bundleRoot, workdir, { recursive: true, force: false, errorOnExist: true, filter: async source => {
    const info = await lstat(source);
    if ((!info.isFile() && !info.isDirectory()) || ++files > 512 || (bytes += info.size) > 8_000_000) throw new Error();
    return true;
  } });
  const workflow = engine.parseActionWorkflowDocument(await readFile(join(workdir, workflowFile), 'utf8'));
  const docker = process.env.GANYX_ACTIONS_DOCKER_ENABLED === '1' && process.env.DOCKER_HOST?.startsWith('unix://');
  const { check, inspect, resolver } = await createActionSources(engine, workdir, policyFile, docker);
  check(workflow);
  await inspect(workdir);
  const inputFile = join(workdir, '.ganyx-input.json');
  await writeFile(inputFile, JSON.stringify({ input: request.input, scope: request.scope }), { mode: 0o600, flag: 'wx' });
  const options = { workflow, workdir, outputDir, timeoutMs: 45_000,
    environment: { PATH: process.env.PATH ?? '/usr/bin:/bin', GANYX_INPUT_FILE: inputFile,
      ...Object.fromEntries(['ACTIONS_RUNTIME_URL', 'ACTIONS_CACHE_URL', 'ACTIONS_RESULTS_URL', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_CACHE_SERVICE_V2']
        .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]])),
      ...(docker ? { DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_BUILDKIT: '0' } : {}),
      GANYX_OWNER_ID: request.scope.ownerId, GANYX_SESSION_ID: request.scope.sessionId, GANYX_RUN_ID: request.scope.runId },
    runtimeContext: { attemptId: request.scope.runId, runId: request.scope.runId, workdir, outputDir,
      runnerLabels: ['self-hosted', process.platform === 'darwin' ? 'macos' : 'linux'] },
    actionResolver: resolver,
    driver: { kind: 'host' }, runtimeServices: { enabled: false },
  };
  const expanded = await engine.expandReusableWorkflowsForExecution(workflow, options);
  check(expanded);
  const steps = []; let failed = false;
  for (const execute of [engine.executeWorkflowSetupSteps, engine.executeWorkflowPostSteps]) {
    try { steps.push(...await execute({ ...options, workflow: expanded })); }
    catch { failed = true; }
  }
  if (docker) await engine.cleanupWorkflowJobServices?.(outputDir, options.environment);
  if (failed || steps.some(step => step.status === 'failed')) throw new Error();
  process.stdout.write(JSON.stringify({ steps: steps.map(step => ({ index: step.index, label: step.label, status: step.status,
    outcome: step.outcome, conclusion: step.conclusion, exitCode: step.exitCode, outputs: step.outputs?.stepOutputs ?? {} })) }));
} catch {
  process.stderr.write('legacy_actions_failed_or_unsupported\n');
  process.exitCode = 1;
}
